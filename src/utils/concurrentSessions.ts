import { feature } from 'bun:bundle'
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  unlink,
  writeFile,
} from 'fs/promises'
import { basename, join } from 'path'
import {
  getAttacherCaps,
  getIsInteractive,
  getOriginalCwd,
  getSessionId,
  onSessionSwitch,
} from '../bootstrap/state.js'
import { isReadOnlyHelperProcess } from '../bootstrap/state/sessionLifecycle.js'
import { registerCleanup } from './cleanupRegistry.js'
import { logForDebugging } from './debug.js'
import { isDisklessActive, logDisklessWriteSkipped } from './disklessGuards.js'
import { envDynamic } from './envDynamic.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from './envUtils.js'
import { errorMessage, isFsInaccessible } from './errors.js'
import {
  buildProcessStartIdentityFields,
  getProcessLstartString,
  isProcessRunning,
} from './genericProcessUtils.js'
import { getPlatform } from './platform.js'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'
import { jsonParse, jsonStringify } from './slowOperations.js'
import { getAgentId } from './teammate.js'
import { isDeadMessagingPid } from './udsMessaging.js'

import { getBridgeSessionId } from './residualFinalEnvGates.js'
/** densable Vu / kp — same fold as `normalizeSessionNameKey` (no import cycle). */
function vu(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}]/gu, ch => (/\s/.test(ch) ? ch : ''))
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
}

export type SessionKind = 'interactive' | 'bg' | 'daemon' | 'daemon-worker'
export type SessionStatus = 'busy' | 'idle' | 'waiting'

/** Official `_2t` @180535795 — registry `peerProtocol`. */
export const PEER_PROTOCOL = 1

/**
 * Official registry `jobId` — `CLAUDE_JOB_DIR` basename (`~/.claude/jobs/<short>`).
 */
export function registryJobIdFromEnv(
  jobDir: string | undefined = process.env.CLAUDE_JOB_DIR,
): string | undefined {
  if (typeof jobDir !== 'string' || jobDir === '') return undefined
  const id = basename(jobDir)
  return id.length > 0 ? id : undefined
}

/** densable session-registry capability voucher for idle notices (tqo). */
export const SESSION_FEATURE_NOTIFY_IDLE = 'notify_idle'

/**
 * densable 2.1.238 #28 — `bornSpare && !claimed`.
 * Claimed = CLAUDE_JOB_DIR/state.json exists (LPd). No storageV5 poll.
 */
export function computeSpareFlag(opts: {
  kind: SessionKind
  bgSource?: string
  claimed: boolean
}): true | undefined {
  const born = opts.kind === 'bg' && opts.bgSource === 'spare'
  return born && !opts.claimed ? true : undefined
}

/** densable LPd — claimed iff jobDir/state.json is present. */
export async function isSpareJobClaimed(
  jobDir: string | undefined = process.env.CLAUDE_JOB_DIR,
): Promise<boolean> {
  if (!jobDir) return false
  try {
    await lstat(join(jobDir, 'state.json'))
    return true
  } catch {
    return false
  }
}

type ConcurrentSessionsHostState = {
  /** densable bornSpare — in-process stamp so first busy can clear spare. */
  sessionBornSpare: boolean
  /** densable $_a.registrySweepPermitted — first probe wins for the host. */
  registrySweepPermitted: Promise<boolean> | undefined
  registeredName: RegisteredSessionName | undefined
  formerNames: FormerSessionName[]
  /** densable `$_a.heldNames` — Vu(name) → last source. */
  heldNames: Map<string, SessionNameSource>
}

const concurrentSessionsHostSlot = new HostSlot<ConcurrentSessionsHostState>(
  () => ({
    sessionBornSpare: false,
    registrySweepPermitted: undefined,
    registeredName: undefined,
    formerNames: [],
    heldNames: new Map<string, SessionNameSource>(),
  }),
)

function getConcurrentSessionsHostState(): ConcurrentSessionsHostState {
  return concurrentSessionsHostSlot.of(getBootstrapSessionHost())
}

function getSessionsDir(): string {
  return join(getClaudeConfigHomeDir(), 'sessions')
}

/** densable wYb — E_a requires this many /proc pid dirs. */
const PROC_SWEEP_MIN_PIDS = 16

/**
 * densable E_a — /proc is a real pid namespace (linux/wsl only).
 * Other platforms return true; a missing or foreign /proc/self fails closed.
 */
async function hasUsableProcMount(): Promise<boolean> {
  const platform = getPlatform()
  if (platform !== 'linux' && platform !== 'wsl') return true
  const self = await readlink('/proc/self').catch(() => null)
  if (self === null || self !== String(process.pid)) return false
  const entries = await readdir('/proc', { withFileTypes: true }).catch(
    () => null,
  )
  if (!entries) return false
  return (
    entries.filter(entry => /^\d+$/.test(entry.name)).length >=
    PROC_SWEEP_MIN_PIDS
  )
}

/**
 * densable $_a.probeRegistrySweepPermitted (2.1.246).
 * WSL always off. Headless allowed on windows/macos; linux headless still
 * needs interactive. Then win container / sandbox / docker / E_a.
 */
async function probeRegistrySweepPermitted(): Promise<boolean> {
  const platform = getPlatform()
  if (platform === 'wsl') return false
  if (!getIsInteractive() && platform !== 'windows' && platform !== 'macos') {
    return false
  }
  if (
    platform === 'windows' &&
    (process.env.CONTAINER_SANDBOX_MOUNT_POINT !== undefined ||
      process.env.USERNAME === 'ContainerAdministrator' ||
      process.env.USERNAME === 'ContainerUser')
  ) {
    return false
  }
  if (
    envDynamic.getIsBubblewrapSandbox() ||
    isEnvTruthy(process.env.IS_SANDBOX) ||
    (await envDynamic.getIsDocker())
  ) {
    return false
  }
  return hasUsableProcMount()
}

/** densable fBr / $_a.isRegistrySweepPermitted. */
export function isRegistrySweepPermitted(): Promise<boolean> {
  const hostState = getConcurrentSessionsHostState()
  return (hostState.registrySweepPermitted ??= probeRegistrySweepPermitted())
}

export function _resetRegistrySweepPermittedForTests(): void {
  getConcurrentSessionsHostState().registrySweepPermitted = undefined
}

/**
 * Kind override from env. Set by the spawner (`claude --bg`, daemon
 * supervisor) so the child can register without the parent having to
 * write the file for it — cleanup-on-exit wiring then works for free.
 * Gated so the env-var string is DCE'd from external builds.
 */
function envSessionKind(): SessionKind | undefined {
  if (feature('BG_SESSIONS')) {
    const k = process.env.CLAUDE_CODE_SESSION_KIND
    if (k === 'bg' || k === 'daemon' || k === 'daemon-worker') return k
  }
  return undefined
}

/**
 * True when this REPL is running inside a `claude --bg` tmux session.
 * Exit paths (/exit, ctrl+c, ctrl+d) should detach the attached client
 * instead of killing the process.
 */
export function isBgSession(): boolean {
  return envSessionKind() === 'bg'
}

/**
 * densable Pte() = ts() && !uE()
 *   ts = SESSION_KIND === 'bg'
 *   uE = attacherCaps truthy (terminal attached via attach / agent-view)
 *
 * Interactive panels that need a TTY (MCP OAuth, /mcp settings,
 * /install-github-app) refuse when this is true; agent-view attach sets
 * caps so the same commands work after attach (#32).
 */
export function isBgSessionWithoutTerminal(): boolean {
  if (!isBgSession()) return false
  return !getAttacherCaps()
}

/** densable KGo — MCP OAuth while bg has no attached terminal. */
export const BG_NO_TERMINAL_MCP_AUTH_MSG =
  "Can't authenticate MCP servers while no terminal is attached to this background session. Attach to it and try again."

/** densable uYp — /mcp panel while bg has no attached terminal. */
export const BG_NO_TERMINAL_MCP_SETTINGS_MSG =
  "Can't open MCP settings while no terminal is attached to this background session. Attach to it and run /mcp again, or use `/mcp enable|disable|reconnect <server>` to steer without the panel."

/** densable install-github-app entry refuse. */
export const BG_NO_TERMINAL_INSTALL_GITHUB_APP_MSG =
  "Can't run /install-github-app while no terminal is attached to this background session. Attach to it and run the command again."

/**
 * Write a PID file for this session and register cleanup.
 *
 * Registers all top-level sessions — interactive CLI, SDK (vscode, desktop,
 * typescript, python, -p), bg/daemon spawns — so `claude ps` sees everything
 * the user might be running. Skips only teammates/subagents, which would
 * conflate swarm usage with genuine concurrency and pollute ps with noise.
 *
 * Returns true if registered, false if skipped.
 * Errors logged to debug, never thrown.
 */
export async function registerSession(storageV5?: unknown): Promise<boolean> {
  if (getAgentId() != null) return false
  // Official 2.1.337 (#341 `n_`): IDE/Desktop read-only helper & config-probe
  // processes must not register in `/list-agents` / `claude ps`.
  if (isReadOnlyHelperProcess()) return false

  const v5 = asPidStorageV5(storageV5)
  const dir = getSessionsDir()
  const pidFile = join(dir, `${process.pid}.json`)
  if (!v5 && isDisklessActive()) {
    logDisklessWriteSkipped('concurrentSessions', pidFile)
    return false
  }

  const kind: SessionKind = envSessionKind() ?? 'interactive'

  if (!v5) {
    registerCleanup(async () => {
      try {
        await unlink(pidFile)
      } catch {
        // ENOENT is fine (already deleted or never written)
      }
    })
  }

  try {
    if (!v5) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700)
    }
    // Official CLAUDE_CODE_BRIDGE_SESSION_ID densable — seed PID file when
    // child is spawned already attached to a bridge session (peer dedup).
    let envBridgeSessionId: string | undefined
    envBridgeSessionId = getBridgeSessionId()
    // densable 2.1.232 #4 YM_: stamp process-start identity so live holders
    // are only sessions with a real procStart/procStartFt (not PID recycle).
    let processStartFields: { procStart?: string; procStartFt?: string } = {}
    try {
      const identity = await getProcessLstartString(process.pid)
      processStartFields = buildProcessStartIdentityFields(identity)
    } catch (e) {
      logForDebugging(
        `[concurrentSessions] procStart stamp failed: ${errorMessage(e)}`,
      )
    }
    // densable 2.1.238 #28 — bornSpare in-process; spare:true only while unclaimed.
    const hostState = getConcurrentSessionsHostState()
    hostState.sessionBornSpare =
      kind === 'bg' && process.env.CLAUDE_BG_SOURCE === 'spare'
    const spare = hostState.sessionBornSpare
      ? computeSpareFlag({
          kind,
          bgSource: process.env.CLAUDE_BG_SOURCE,
          claimed: await isSpareJobClaimed(),
        })
      : undefined
    const jobId = registryJobIdFromEnv()
    const record: Record<string, unknown> = {
      pid: process.pid,
      sessionId: getSessionId(),
      cwd: getOriginalCwd(),
      startedAt: Date.now(),
      kind,
      peerProtocol: PEER_PROTOCOL,
      ...(jobId ? { jobId } : {}),
      entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
      ...processStartFields,
      ...(envBridgeSessionId ? { bridgeSessionId: envBridgeSessionId } : {}),
      ...(feature('UDS_INBOX')
        ? {
            messagingSocketPath: process.env.CLAUDE_CODE_MESSAGING_SOCKET,
            features: [SESSION_FEATURE_NOTIFY_IDLE],
          }
        : {}),
      ...(feature('BG_SESSIONS')
        ? {
            name: process.env.CLAUDE_CODE_SESSION_NAME,
            logPath: process.env.CLAUDE_CODE_SESSION_LOG,
            agent: process.env.CLAUDE_CODE_AGENT,
          }
        : {}),
      ...(spare ? { spare: true } : {}),
    }
    if (v5) {
      const written = await v5.write(
        concurrentSessionPidFileKey(),
        jsonStringify(record),
        { publishDiscipline: 'inPlace' },
      )
      if (!written.ok) {
        throw new Error(
          `[concurrentSessions] v5 pid-file write failed: ${written.error?.code ?? 'write'}`,
        )
      }
    } else {
      await writeFile(pidFile, jsonStringify(record))
    }
    // --resume / /resume mutates getSessionId() via switchSession. Without
    // this, the PID file's sessionId goes stale and `claude ps` sparkline
    // reads the wrong transcript.
    onSessionSwitch(id => {
      void updatePidFile({ sessionId: id })
    })
    return true
  } catch (e) {
    logForDebugging(`[concurrentSessions] register failed: ${errorMessage(e)}`)
    return false
  }
}

type ConcurrentSessionPidStorage = {
  read: (reqs: unknown[]) => Promise<{
    ok: boolean
    value?: { items: Array<{ found: boolean; value?: Uint8Array }> }
    error?: { code: string }
  }>
  write: (
    key: unknown,
    value: string,
    opts?: { publishDiscipline?: string },
  ) => Promise<{ ok: boolean; error?: { code: string } }>
}

function concurrentSessionPidFileKey(): { namespace: 'session'; file: string } {
  return { namespace: 'session', file: `${process.pid}.json` }
}

function asPidStorageV5(
  value: unknown,
): ConcurrentSessionPidStorage | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const rec = value as { read?: unknown; write?: unknown }
  if (typeof rec.read !== 'function' || typeof rec.write !== 'function') {
    return undefined
  }
  return value as ConcurrentSessionPidStorage
}

/**
 * densable leftover `Vn(patch, storageV5)`.
 * When storageV5 is present: official `t.read([wl()])` then
 * `t.write(wl(), json, {publishDiscipline:"inPlace"})`.
 */
async function updatePidFile(
  patch: Record<string, unknown>,
  storageV5?: unknown,
): Promise<boolean> {
  const v5 = asPidStorageV5(storageV5)
  if (!v5 && isDisklessActive()) {
    return false
  }
  const pidFile = join(getSessionsDir(), `${process.pid}.json`)
  if (v5) {
    const key = concurrentSessionPidFileKey()
    try {
      const read = await v5.read([key])
      if (!read.ok) {
        logForDebugging(
          `[concurrentSessions] updatePidFile failed: ${read.error?.code ?? 'read'}`,
        )
        return false
      }
      const item = read.value?.items[0]
      if (!item?.found || item.value === undefined) {
        logForDebugging(
          '[concurrentSessions] updatePidFile failed: pid file not found',
        )
        return false
      }
      const current = jsonParse(
        Buffer.from(item.value).toString('utf8'),
      ) as Record<string, unknown>
      const next: Record<string, unknown> = { ...current, ...patch }
      for (const field of Object.keys(patch)) {
        if (patch[field] === undefined) delete next[field]
      }
      const written = await v5.write(key, jsonStringify(next), {
        publishDiscipline: 'inPlace',
      })
      if (!written.ok) {
        logForDebugging(
          `[concurrentSessions] updatePidFile failed: ${written.error?.code ?? 'write'}`,
        )
        return false
      }
      return true
    } catch (e) {
      logForDebugging(
        `[concurrentSessions] updatePidFile failed: ${errorMessage(e)}`,
      )
      return false
    }
  }
  try {
    const data = jsonParse(await readFile(pidFile, 'utf8')) as Record<
      string,
      unknown
    >
    const next: Record<string, unknown> = { ...data, ...patch }
    for (const key of Object.keys(patch)) {
      if (patch[key] === undefined) delete next[key]
    }
    await writeFile(pidFile, jsonStringify(next))
    return true
  } catch (e) {
    logForDebugging(
      `[concurrentSessions] updatePidFile failed: ${errorMessage(e)}`,
    )
    return false
  }
}

/** densable pid registry `nameSource` for uniqueness / Bid. */
export type SessionNameSource = 'user' | 'collision' | 'derived' | 'auto'

/** densable `$_a.registeredName` / `QV()`. */
export type RegisteredSessionName = {
  name: string
  source: SessionNameSource
  since: number
}

/** densable `$_a.formerNames` row (`$Hm` listing hint). */
export type FormerSessionName = {
  name: string
  until: number
}

/** densable FYb — name must be held this long before it becomes former. */
export const FORMER_NAME_MIN_HOLD_MS = 10_000
/** densable `_ti` / MAX_FORMER_NAMES. */
export const MAX_FORMER_NAMES = 3

/**
 * densable `$_a.setRegisteredName`.
 * Same-key rename keeps `since` and does not push held/former.
 */
export function setRegisteredName(
  name: string,
  source: SessionNameSource,
): void {
  const hostState = getConcurrentSessionsHostState()
  const prev = hostState.registeredName
  const now = Date.now()
  const key = vu(name)
  if (prev && vu(prev.name) === key) {
    hostState.registeredName = { name, source, since: prev.since }
    return
  }
  if (prev) hostState.heldNames.set(vu(prev.name), prev.source)
  hostState.heldNames.delete(key)
  hostState.formerNames = hostState.formerNames.filter(
    entry => vu(entry.name) !== key,
  )
  if (
    prev &&
    prev.source !== 'derived' &&
    now - prev.since >= FORMER_NAME_MIN_HOLD_MS
  ) {
    const prevKey = vu(prev.name)
    hostState.formerNames = [
      { name: prev.name, until: now },
      ...hostState.formerNames.filter(entry => vu(entry.name) !== prevKey),
    ].slice(0, MAX_FORMER_NAMES)
  }
  hostState.registeredName = { name, source, since: now }
}

/** densable `QV`. */
export function getRegisteredSessionName(): RegisteredSessionName | undefined {
  return getConcurrentSessionsHostState().registeredName
}

/** densable `UYb`. */
export function getHeldSessionNames(): ReadonlyMap<string, SessionNameSource> {
  return getConcurrentSessionsHostState().heldNames
}

export function getFormerSessionNames(): readonly FormerSessionName[] {
  return getConcurrentSessionsHostState().formerNames
}

export function __resetRegisteredSessionNameForTests(): void {
  const hostState = getConcurrentSessionsHostState()
  hostState.registeredName = undefined
  hostState.formerNames = []
  hostState.heldNames.clear()
}

/**
 * densable `YCe` — `setRegisteredName` then pid-file `jht`.
 * Disk `nameSource` is only `derived` / `collision` (official omit user/auto).
 */
export async function updateSessionName(
  name: string | undefined,
  source: SessionNameSource = 'user',
  storageV5?: unknown,
): Promise<boolean> {
  if (!name) return true
  setRegisteredName(name, source)
  const hostState = getConcurrentSessionsHostState()
  const persistSource =
    source === 'derived' || source === 'collision' ? source : undefined
  return updatePidFile(
    {
      name,
      nameSource: persistSource,
      formerNames:
        hostState.formerNames.length > 0 ? hostState.formerNames : undefined,
      nameSince: hostState.registeredName?.since ?? Date.now(),
      updatedAt: Date.now(),
    },
    storageV5,
  )
}

/**
 * Toggle the pinned state for this session's PID file.
 */
export async function updateSessionPinned(pinned: boolean): Promise<void> {
  await updatePidFile({ pinned })
}

/**
 * Link a PR to this session's PID file for agent view display.
 */
export async function updateSessionPr(
  prNumber: number | undefined,
  prRepository: string | undefined,
): Promise<void> {
  await updatePidFile({ prNumber, prRepository })
}

/**
 * Patch another session's PID file by PID. Used by the agent view to
 * pin/rename/update sessions that belong to other processes.
 */
export async function patchSessionByPid(
  pid: number,
  patch: Record<string, unknown>,
): Promise<void> {
  if (isDisklessActive()) {
    return
  }
  const pidFile = join(getSessionsDir(), `${pid}.json`)
  try {
    const data = jsonParse(await readFile(pidFile, 'utf8')) as Record<
      string,
      unknown
    >
    await writeFile(pidFile, jsonStringify({ ...data, ...patch }))
  } catch (e) {
    logForDebugging(
      `[concurrentSessions] patchSessionByPid(${pid}) failed: ${errorMessage(e)}`,
    )
  }
}

/**
 * Record this session's Remote Control session ID so peer enumeration can
 * dedup: a session reachable over both UDS and bridge should only appear
 * once (local wins). Cleared on bridge teardown so stale IDs don't
 * suppress a legitimately-remote session after reconnect.
 */
export async function updateSessionBridgeId(
  bridgeSessionId: string | null,
): Promise<void> {
  await updatePidFile({ bridgeSessionId })
}

/**
 * Push live activity state for `claude ps`. Fire-and-forget from REPL's
 * status-change effect — a dropped write just means ps falls back to
 * transcript-tail derivation for one refresh.
 */
export async function updateSessionActivity(patch: {
  status?: SessionStatus
  waitingFor?: string
  lastMessage?: string
}): Promise<void> {
  if (!feature('BG_SESSIONS')) return
  // densable zMn — first busy of a bornSpare worker clears spare:true.
  const clearSpare =
    getConcurrentSessionsHostState().sessionBornSpare && patch.status === 'busy'
  // Official tMe @180542998 — status write also stamps statusUpdatedAt.
  const now = Date.now()
  await updatePidFile({
    ...patch,
    updatedAt: now,
    ...(patch.status !== undefined ? { statusUpdatedAt: now } : {}),
    ...(clearSpare ? { spare: undefined } : {}),
  })
}

/**
 * densable kla / messaging-socket stamp — refresh PID registry socket path +
 * `features: ["notify_idle"]` voucher after the inbox binds (or clears).
 */
export async function updateSessionMessagingSocket(
  messagingSocketPath: string | undefined,
): Promise<void> {
  if (!feature('UDS_INBOX')) return
  await updatePidFile({
    messagingSocketPath,
    features: messagingSocketPath ? [SESSION_FEATURE_NOTIFY_IDLE] : undefined,
  })
}

/**
 * densable 2.1.232 #4 `u2e` / `listLive` — live session records from the PID
 * registry (`~/.claude/sessions/<pid>.json`), including names for uniqueness.
 * Stale PID files are swept (same rules as {@link countConcurrentSessions}).
 */
export type LiveSessionRecord = {
  pid: number
  sessionId?: string
  name?: string
  startedAt: number
  nameSince?: number
  /** densable unix / non-FFI win32 process-start identity. */
  procStart?: string
  /** densable win32 kernel32 FFI FILETIME identity. */
  procStartFt?: string
  /** densable nameSource: user | collision | derived | auto */
  nameSource?: SessionNameSource
  kind?: SessionKind
  messagingSocketPath?: string
  /**
   * densable session-registry `features` voucher list.
   * Idle subscribe treats a present record that lacks `notify_idle` as peer-unsupported.
   */
  features?: string[]
  /** densable 2.1.238 #28 — unclaimed pre-warm spare. */
  spare?: boolean
  /** Official 2.1.337 (#212): session activity status (`busy` / `idle` / `waiting`). */
  status?: SessionStatus
  cwd?: string
  entrypoint?: string
  hostSessionId?: string
  unwatched?: boolean
}

export async function listLiveSessionRecords(): Promise<LiveSessionRecord[]> {
  if (isDisklessActive()) {
    return []
  }
  const dir = getSessionsDir()
  let files: string[]
  try {
    files = await readdir(dir)
  } catch (e) {
    if (!isFsInaccessible(e)) {
      logForDebugging(
        `[concurrentSessions] listLive readdir failed: ${errorMessage(e)}`,
      )
    }
    return []
  }

  const live: LiveSessionRecord[] = []
  // densable b1e: sweep only when fBr && b7 (ESRCH). EPERM stays listed.
  const sweepPermitted = await isRegistrySweepPermitted()
  for (const file of files) {
    if (!/^\d+\.json$/.test(file)) continue
    const pid = parseInt(file.slice(0, -5), 10)
    if (Number.isNaN(pid)) continue
    if (pid !== process.pid && isDeadMessagingPid(pid)) {
      if (sweepPermitted) {
        void unlink(join(dir, file)).catch(() => {})
      }
      continue
    }
    try {
      const data = jsonParse(await readFile(join(dir, file), 'utf8')) as Record<
        string,
        unknown
      >
      const startedAt =
        typeof data.startedAt === 'number' ? data.startedAt : Date.now()
      const name = typeof data.name === 'string' ? data.name : undefined
      const nameSince =
        typeof data.nameSince === 'number' ? data.nameSince : undefined
      const procStart =
        typeof data.procStart === 'string' ? data.procStart : undefined
      const procStartFt =
        typeof data.procStartFt === 'string' ? data.procStartFt : undefined
      const nameSourceRaw = data.nameSource
      const nameSource =
        nameSourceRaw === 'user' ||
        nameSourceRaw === 'collision' ||
        nameSourceRaw === 'derived' ||
        nameSourceRaw === 'auto'
          ? nameSourceRaw
          : undefined
      const sessionId =
        typeof data.sessionId === 'string' ? data.sessionId : undefined
      const kind =
        data.kind === 'interactive' ||
        data.kind === 'bg' ||
        data.kind === 'daemon' ||
        data.kind === 'daemon-worker'
          ? data.kind
          : undefined
      const messagingSocketPath =
        typeof data.messagingSocketPath === 'string'
          ? data.messagingSocketPath
          : undefined
      const features = Array.isArray(data.features)
        ? data.features.filter((f): f is string => typeof f === 'string')
        : undefined
      const status =
        data.status === 'busy' ||
        data.status === 'idle' ||
        data.status === 'waiting'
          ? data.status
          : undefined
      const cwd = typeof data.cwd === 'string' ? data.cwd : undefined
      const entrypoint =
        typeof data.entrypoint === 'string' ? data.entrypoint : undefined
      const hostSessionId =
        typeof data.hostSessionId === 'string' ? data.hostSessionId : undefined
      const unwatched = data.unwatched === true ? true : undefined
      live.push({
        pid,
        sessionId,
        name,
        startedAt,
        nameSince,
        procStart,
        procStartFt,
        nameSource,
        kind,
        messagingSocketPath,
        features,
        ...(data.spare === true ? { spare: true } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(entrypoint !== undefined ? { entrypoint } : {}),
        ...(hostSessionId !== undefined ? { hostSessionId } : {}),
        ...(unwatched !== undefined ? { unwatched } : {}),
      })
    } catch (e) {
      logForDebugging(
        `[concurrentSessions] listLive read ${file} failed: ${errorMessage(e)}`,
      )
    }
  }
  return live
}

/**
 * Count live concurrent CLI sessions (including this one).
 * Filters out stale PID files (crashed sessions) and deletes them.
 * Returns 0 on any error (conservative).
 */
export async function countConcurrentSessions(): Promise<number> {
  if (isDisklessActive()) {
    return 0
  }
  const dir = getSessionsDir()
  let files: string[]
  try {
    files = await readdir(dir)
  } catch (e) {
    if (!isFsInaccessible(e)) {
      logForDebugging(`[concurrentSessions] readdir failed: ${errorMessage(e)}`)
    }
    return 0
  }

  let count = 0
  // densable mBr: qS counts; !b7 skip; !fBr skip; else unlink.
  const sweepPermitted = await isRegistrySweepPermitted()
  for (const file of files) {
    // Strict filename guard: only `<pid>.json` is a candidate. parseInt's
    // lenient prefix-parsing means `2026-03-14_notes.md` would otherwise
    // parse as PID 2026 and get swept as stale — silent user data loss.
    // See anthropics/claude-code#34210.
    if (!/^\d+\.json$/.test(file)) continue
    const pid = parseInt(file.slice(0, -5), 10)
    if (pid === process.pid) {
      count++
      continue
    }
    if (isProcessRunning(pid)) {
      count++
      continue
    }
    if (!isDeadMessagingPid(pid)) continue
    if (!sweepPermitted) continue
    void unlink(join(dir, file)).catch(() => {})
  }
  return count
}

/**
 * Official 2.1.354 (#20): Notice shown when resuming a conversation in a
 * terminal while it is still open in the desktop app or another terminal,
 * because the two sessions cannot see each other's work.
 */
export function formatConcurrentResumeNotice(
  otherHolders: ReadonlyArray<Pick<LiveSessionRecord, 'entrypoint' | 'kind'>>,
): string | null {
  if (otherHolders.length === 0) return null
  const hasDesktop = otherHolders.some(
    h =>
      h.entrypoint === 'claude-desktop' ||
      h.entrypoint === 'desktop' ||
      h.entrypoint?.toLowerCase().includes('desktop'),
  )
  const hasTerminal = otherHolders.some(
    h =>
      !(
        h.entrypoint === 'claude-desktop' ||
        h.entrypoint === 'desktop' ||
        h.entrypoint?.toLowerCase().includes('desktop')
      ),
  )
  const where =
    hasDesktop && hasTerminal
      ? 'the desktop app and another terminal'
      : hasDesktop
        ? 'the desktop app'
        : 'another terminal'
  return `This conversation is still open in ${where} — the two can't see each other's work.`
}

export async function detectConcurrentOpenSessionNotice(
  sessionId: string,
  options?: {
    currentPid?: number
    listRecords?: () => Promise<LiveSessionRecord[]>
  },
): Promise<string | null> {
  if (!sessionId) return null
  const selfPid = options?.currentPid ?? process.pid
  const records = await (options?.listRecords ?? listLiveSessionRecords)()
  const otherHolders = records.filter(
    rec =>
      rec.pid !== selfPid &&
      rec.sessionId === sessionId &&
      rec.kind !== 'daemon' &&
      rec.kind !== 'daemon-worker',
  )
  return formatConcurrentResumeNotice(otherHolders)
}

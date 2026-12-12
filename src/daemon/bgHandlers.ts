/**
 * Background session lifecycle command handlers (`ps`, `logs`, `attach`, `kill`,
 * `rm`, `bg`, `respawn`).
 *
 * Lives under `src/daemon/` (re-exported by `src/cli/bg.ts`) so
 * `src/daemon/main.ts` dispatches background session subcommands without
 * inverting into `src/cli/`.
 */
import { feature } from 'bun:bundle'
import { randomUUID } from 'crypto'
import { unlink } from 'fs/promises'
import { basename, join } from 'path'
import { backgroundServiceLabel } from '../bridge/remoteControlServers.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../services/analytics/index.js'
import { logEventAsync } from '../services/analytics/index.js'
import { getDispatcherAccountFromOauthToken } from '../utils/auth.js'
import { dispatcherReattachEnv } from '../utils/bgDispatcherAccount.js'
import {
  getSessionsDir,
  listLiveSessions,
  type SessionEntry,
} from '../utils/bgSessionHelpers.js'
import { tryProcessCwd } from '../utils/cachePaths.js'
import { logForDebugging } from '../utils/debug.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from '../utils/envUtils.js'
import { errorMessage } from '../utils/errors.js'
import { isProcessRunning } from '../utils/genericProcessUtils.js'
import { rewriteAddDirForBgWorktree } from '../utils/permissions/permissionSetup.js'
import { openAgentsViewOnDetach } from './bg/agentsViewOpener.js'
import {
  findRootFlagIndex,
  hasRootFlag,
  lastValueSlot,
  looksLikeOption,
  SHORT_HEX_ID_RE,
} from './bg/argv.js'
import { selectEngine } from './bg/engines/index.js'
import {
  APC_ERROR_CODE_RE,
  type DetachAttachResult,
  formatBgHints,
  shouldOpenAgentsViewOnDetach,
  stripBgFlags,
} from './bg/helpers.js'
import { formatClaudeLogsReplay } from './bg/logsReplay.js'
import {
  sanitizeDaemonControlError,
  subscribeJobStreamTail,
} from './bg/logsSubscribe.js'

export { listLiveSessions, type SessionEntry }

export function findSession(
  sessions: SessionEntry[],
  target: string,
): SessionEntry | undefined {
  const asNum = parseInt(target, 10)
  const exact = sessions.find(
    s =>
      s.sessionId === target ||
      s.pid === asNum ||
      (s.name && s.name === target),
  )
  if (exact) return exact
  const needle = target.trim().toLowerCase()
  if (!needle) return undefined
  const partial = sessions.filter(s => s.name?.toLowerCase().includes(needle))
  return partial.length === 1 ? partial[0] : undefined
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString()
}

/**
 * Resolve the engine type for an existing session.
 * Backward-compatible: sessions without an `engine` field are inferred
 * from the presence of `tmuxSessionName`.
 */
function resolveSessionEngine(session: SessionEntry): 'tmux' | 'detached' {
  if (session.engine) return session.engine
  return session.tmuxSessionName ? 'tmux' : 'detached'
}

/**
 * `claude daemon status` / `claude ps` — list live sessions.
 */
export async function psHandler(_args: string[]): Promise<void> {
  const sessions = await listLiveSessions()

  if (sessions.length === 0) {
    console.log('No active sessions.')
    return
  }

  console.log(
    `${sessions.length} active session${sessions.length > 1 ? 's' : ''}:\n`,
  )

  for (const s of sessions) {
    const engineType = resolveSessionEngine(s)
    const parts: string[] = [
      `  PID: ${s.pid}`,
      `  Kind: ${s.kind}`,
      `  Engine: ${engineType}`,
      `  Session: ${s.sessionId}`,
      `  CWD: ${s.cwd}`,
    ]

    if (s.name) parts.push(`  Name: ${s.name}`)
    if (s.startedAt) parts.push(`  Started: ${formatTime(s.startedAt)}`)
    if (s.status) parts.push(`  Status: ${s.status}`)
    if (s.waitingFor) parts.push(`  Waiting for: ${s.waitingFor}`)
    if (s.bridgeSessionId) parts.push(`  Bridge: ${s.bridgeSessionId}`)
    if (s.tmuxSessionName) parts.push(`  Tmux: ${s.tmuxSessionName}`)
    if (s.logPath) parts.push(`  Log: ${s.logPath}`)

    console.log(parts.join('\n'))
    console.log()
  }
}

const CLI_BG_LOGS =
  'cli_bg_logs' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
const CLI_BG_LOGS_READ_FAILED =
  'read_failed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
const CLI_BG_RESPAWN =
  'cli_bg_respawn' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS

const NAME_HINT =
  'Part of the session name works in place of the id. Put a name with spaces in quotes.'
const LOGS_USAGE = 'claude logs <id|name>'
const LOGS_DESCRIPTION = `Print the background session's recent terminal output. ${NAME_HINT}`
const HEX_PREFIX_RE = /^[a-f0-9]{1,8}$/
const JOB_SHORT_ID_RE = /^[a-f0-9]{8}$/
const MAX_NAME_MATCHES = 20
const MAX_TASK_TEXT_NOTES = 3

/** Gold `ov` @187616399 sha=0bd2593aeb86dc1f — flushed stdout write. */
async function writeStdoutFlushed(text: string): Promise<void> {
  await new Promise<void>(resolve => {
    process.stdout.write(text, () => resolve())
  })
}

/**
 * Gold `Ype` @187616616 + `Pi` @187616733 sha=008b1b49d3a37fd4.
 * Ype is flushAnalyticsSinks (local leftover: 1P shutdown). Nj is
 * generic shutdown, not a logs-exit caller — do not invent mode reset.
 */
async function exitAfterAnalyticsFlush(code: number): Promise<void> {
  try {
    const { shutdown1PEventLogging } = await import(
      '../services/analytics/firstPartyEventLogger.js'
    )
    await shutdown1PEventLogging()
  } catch {
    // gold Ype swallows flush errors
  }
  process.exit(code)
}

/** Official rAn — rank job name/intent match (3 exact name, 2 substr name, 1 intent, 0 none). */
export function rankJobNameMatch(
  state: { name?: string; displayIntent?: string; intent: string },
  needleLower: string,
): 0 | 1 | 2 | 3 {
  if (!needleLower) return 0
  const name = state.name?.toLowerCase() ?? ''
  if (name === needleLower) return 3
  if (name.includes(needleLower)) return 2
  if (
    state.displayIntent?.toLowerCase().includes(needleLower) ||
    state.intent.toLowerCase().includes(needleLower)
  ) {
    return 1
  }
  return 0
}

function sanitizeJobPreview(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > 32 ? `${clean.slice(0, 31)}\u2026` : clean
}

/**
 * Gold `dn`/`ht` — resolve 8-hex job prefix or partial session name.
 */
async function resolveLogsJobId(
  target: string | undefined,
): Promise<{ short: string; byName: boolean; nameLines: string }> {
  if (target === '--help' || target === '-h') {
    process.stdout.write(`Usage: ${LOGS_USAGE}\n\n  ${LOGS_DESCRIPTION}\n`)
    process.exit(0)
  }
  if (target?.startsWith('-')) {
    process.stderr.write(`unknown option '${target}'\nUsage: ${LOGS_USAGE}\n`)
    process.exit(1)
  }
  if (!target) {
    process.stderr.write(`Usage: ${LOGS_USAGE}\n`)
    process.exit(1)
  }

  const { resolveJobShortByPrefix } = await import('./deleteJob.js')
  const resolved = await resolveJobShortByPrefix(target)
  if (resolved.ok) {
    return { short: resolved.short, byName: false, nameLines: '' }
  }

  const trimmedLower = target.trim().toLowerCase()
  const canTryName =
    resolved.kind === 'none' && !HEX_PREFIX_RE.test(trimmedLower)
  if (canTryName) {
    const { isBhSettled, isTerminalState, listAllJobs } = await import(
      './jobState.js'
    )
    const jobs = await listAllJobs().catch(() => [])
    const ranked = jobs
      .filter(j => JOB_SHORT_ID_RE.test(j.short))
      .map(j => ({
        id: j.short,
        state: j.state,
        rank: rankJobNameMatch(j.state, trimmedLower),
      }))
      .filter(j => j.rank !== 0)
    const hasNameMatch = ranked.some(j => j.rank === 2 || j.rank === 3)
    const isFinished = (s: (typeof ranked)[number]['state']) =>
      isTerminalState(s) && !(s.state === 'done' && isBhSettled(s))
    const candidates = ranked.filter(j => j.rank !== 1 || !isFinished(j.state))
    if (candidates.length === 1 && hasNameMatch) {
      const { id, state } = candidates[0]!
      const others = ranked
        .filter(j => j.id !== id)
        .sort((a, b) => {
          const at = a.state.firstTerminalAt ?? ''
          const bt = b.state.firstTerminalAt ?? ''
          if (at !== bt) return at < bt ? 1 : -1
          return a.id < b.id ? -1 : 1
        })
      const shown = others
        .slice(0, MAX_TASK_TEXT_NOTES)
        .map(
          j =>
            `  ${j.id}  ${sanitizeJobPreview(j.state.name || (j.state as { displayIntent?: string }).displayIntent || j.state.intent)}\n`,
        )
      const more = others.length - shown.length
      const extra =
        others.length > 0
          ? `The task text of ${others.length} finished ${others.length === 1 ? 'session' : 'sessions'} has '${sanitizeJobPreview(target)}' too:\n${shown.join('')}${more > 0 ? `  \u2026 and ${more} more\n` : ''}`
          : ''
      const nameLines = `Session ${id} \u00b7 ${sanitizeJobPreview(state.name ?? '')}\n${extra}`
      process.stderr.write(nameLines)
      return { short: id, byName: true, nameLines }
    }
    if (ranked.length > 0) {
      const sorted = ranked
        .slice()
        .sort(
          (a, b) =>
            Number(a.rank === 1) - Number(b.rank === 1) ||
            (a.id < b.id ? -1 : 1),
        )
      const shown = sorted
        .slice(0, MAX_NAME_MATCHES)
        .map(
          ({ id, state, rank }) =>
            `  ${id}  ${sanitizeJobPreview(state.name || (state as { displayIntent?: string }).displayIntent || state.intent)}${hasNameMatch && rank === 1 ? '  (task text)' : ''}\n`,
        )
      const more = ranked.length - shown.length
      const preview = sanitizeJobPreview(target)
      const header = hasNameMatch
        ? `${ranked.length} sessions match '${preview}'`
        : `No session name matches '${preview}'.\nThe task text of ${ranked.length} ${ranked.length === 1 ? 'session' : 'sessions'} has it`
      const footer = !hasNameMatch
        ? 'Use the id, or a session name.'
        : ranked.some(j => j.rank === 2)
          ? 'Use more of the name, or the id.'
          : 'Use the id.'
      process.stderr.write(
        `${header}:\n${shown.join('')}${more > 0 ? `  \u2026 and ${more} more\n` : ''}${footer}\n`,
      )
      process.exit(1)
    }
  }

  const hexHint =
    resolved.kind === 'none' &&
    !JOB_SHORT_ID_RE.test(trimmedLower) &&
    !canTryName
      ? 'Text that can be the start of an id is not read as a name. Use more of the name.\n'
      : ''
  process.stderr.write(
    resolved.kind === 'none'
      ? `No job matching '${target}'. Run 'claude agents' to list running sessions.\n${hexHint}`
      : `Ambiguous prefix '${target}', matches: ${resolved.matches.join(', ')}\n`,
  )
  process.exit(1)
}

/**
 * Official `claude logs <id|name>` — densable `Pmr` @189642272 sha=90e236fb25f3e1ac
 * (export `Pmr as logsHandler`). Replay streamTail via `tr`, write via `ov`,
 * exit via `Pi(0)`.
 */
export async function logsHandler(
  target: string | undefined,
  _storageV5?: unknown,
): Promise<void> {
  const { short } = await resolveLogsJobId(target)
  const streamTail = await new Promise<string[] | string>(resolve => {
    const unsub = subscribeJobStreamTail(
      short,
      500,
      msg => {
        if (msg.type === 'snapshot') {
          unsub()
          const tail = msg.streamTail
          resolve(
            Array.isArray(tail)
              ? tail.map(line => (typeof line === 'string' ? line : ''))
              : [],
          )
        }
      },
      err => {
        unsub()
        resolve(err)
      },
    )
  })

  if (typeof streamTail === 'string') {
    await logEventAsync('tengu_feature_bad', {
      feature_name: CLI_BG_LOGS,
      error_code: CLI_BG_LOGS_READ_FAILED,
    })
    process.stderr.write(
      `Couldn't read logs for ${short} \u2014 ${sanitizeDaemonControlError(streamTail)}\n`,
    )
    return await exitAfterAnalyticsFlush(1)
  }

  const rawRows = process.stdout.rows
  const rows = rawRows || 9999
  await writeStdoutFlushed(
    formatClaudeLogsReplay(streamTail, process.stdout.isTTY === true, rows, {
      preserveScrollback: true,
      rawRows: rawRows ?? 0,
    }),
  )
  await logEventAsync('tengu_feature_ok', { feature_name: CLI_BG_LOGS })
  return await exitAfterAnalyticsFlush(0)
}

/**
 * `claude attach <id|name>` / `claude daemon attach <id|name>` — attach to a
 * background session.
 *
 * Aligned with official 2.1.337 (`zHc` / `Be` / `Ne` / `bt`):
 *   1. Resolve target by ID prefix OR session name across daemon bg jobs FIRST
 *      (own-session guard, daemon ensure, transient-restart retry, `ENOJOB`/exited-job
 *      wake fallback, and reconnect loop via `clientAttach.ts:attachToSession`).
 *   2. Only fall back to legacy `listLiveSessions()` (`tmux`/`detached`) when no
 *      matching daemon bg job exists.
 */
export async function attachHandler(
  target: string | undefined,
  deps?: AttachHandlerDeps,
): Promise<void> {
  const out = deps?.writeStdout ?? (s => process.stdout.write(s))
  const errOut = deps?.writeStderr ?? (s => process.stderr.write(s))

  if (target === '--help' || target === '-h') {
    out(`Usage: ${ATTACH_USAGE}\n\n  ${ATTACH_DESCRIPTION}\n`)
    process.exitCode = 0
    return
  }
  if (target?.startsWith('-')) {
    errOut(`unknown option '${target}'\nUsage: ${ATTACH_USAGE}\n`)
    process.exitCode = 1
    return
  }

  // 1. No target given: check live daemon bg jobs first, then fall back to
  //    legacy tmux/detached sessions.
  if (!target) {
    const listJobs =
      deps?.listAllJobs ??
      (async () => {
        const { listAllJobs } = await import('./jobState.js')
        return listAllJobs()
      })
    const { isTerminalState } = await import('./jobState.js')
    const allJobs = await listJobs().catch(() => [])
    const liveJobs = allJobs.filter(
      j => JOB_SHORT_ID_RE.test(j.short) && !isTerminalState(j.state),
    )
    if (liveJobs.length === 1) {
      await attachDaemonBgJob(liveJobs[0]!.short, false, deps)
      return
    }
    if (liveJobs.length > 1) {
      out('Multiple background sessions. Specify one:\n')
      for (const j of liveJobs) {
        const label = j.state.name ? `${j.state.name} (${j.short})` : j.short
        out(`  ${label}  state=${j.state.state}\n`)
      }
      return
    }

    const legacyList = deps?.listLegacySessions ?? listLiveSessions
    const sessions = await legacyList()
    const bgSessions = sessions.filter(
      s => s.tmuxSessionName || s.engine === 'detached',
    )
    if (bgSessions.length === 0) {
      console.log(
        'No background sessions to attach to. Start one with `claude daemon bg`.',
      )
      return
    }
    if (bgSessions.length === 1) {
      await attachLegacySessionEntry(bgSessions[0]!, deps)
      return
    }
    console.log('Multiple background sessions. Specify one:')
    for (const s of bgSessions) {
      const label = s.name ? `${s.name} (${s.sessionId})` : s.sessionId
      const engineType = resolveSessionEngine(s)
      console.log(`  ${label}  PID=${s.pid}  engine=${engineType}`)
    }
    return
  }

  // 2. Target provided: resolve daemon bg job by ID prefix or session name first.
  const daemonResolution = await resolveDaemonBgJobForAttach(target, deps)
  if (daemonResolution.kind === 'matched') {
    if (daemonResolution.nameLines) {
      errOut(daemonResolution.nameLines)
    }
    await attachDaemonBgJob(
      daemonResolution.short,
      daemonResolution.byName,
      deps,
    )
    return
  }
  if (daemonResolution.kind === 'ambiguous') {
    errOut(
      `'${target}' matches more than one session: ${daemonResolution.matches.join(', ')}\n`,
    )
    await logAttachBad('ambiguous')
    process.exitCode = 1
    return
  }
  if (daemonResolution.kind === 'name_conflict') {
    errOut(daemonResolution.message)
    await logAttachBad('ambiguous')
    process.exitCode = 1
    return
  }

  // 3. No matching daemon bg job — fall back to legacy tmux/detached sessions.
  const legacyList = deps?.listLegacySessions ?? listLiveSessions
  const sessions = await legacyList()
  const session = findSession(sessions, target)
  if (session) {
    await attachLegacySessionEntry(session, deps)
    return
  }

  const trimmedLower = target.trim().toLowerCase()
  const hexHint =
    !JOB_SHORT_ID_RE.test(trimmedLower) && HEX_PREFIX_RE.test(trimmedLower)
      ? 'Text that can be the start of an id is not read as a name. Use more of the name.\n'
      : ''
  errOut(
    `No session matching '${target}'. Run 'claude agents' to list running sessions.\n${hexHint}`,
  )
  await logAttachBad('no_match')
  process.exitCode = 1
}

const CLI_BG_ATTACH =
  'cli_bg_attach' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
const ATTACH_USAGE = 'claude attach <id|name>'
const ATTACH_DESCRIPTION = `Open the background session in this terminal. \u2190 returns to agent view, Ctrl+Z drops back to your shell. The session keeps running either way. ${NAME_HINT}`
/** Official `Lfo` */
const ATTACH_TRANSIENT_ERR_RE = /ERESPAWNING|ESTARTING/
/** Official `Mfo` */
const ATTACH_SOCKET_TRANSIENT_RE =
  /\bE(?:NOENT|CONNREFUSED|CONNRESET)\b|control socket closed/
/** Official `$fo` */
const ATTACH_STALLED_RE = /ESTALLED|EUNVERIFIED|EHOSTDEAD/
/** Official `_in` */
const ATTACH_KICKED_PREFIX_RE = /^EKICKED:\s*/
/** Official `jn` (60s) */
const ATTACH_TRANSIENT_MAX_MS = 60_000
/** Official `Kn` (2s) */
const ATTACH_TRANSIENT_STATUS_DELAY_MS = 2_000
/** Official `RGt` */
const TERMINAL_HOST_DIED_DETAIL =
  'terminal host process died \u2014 press Enter to restart'
/** Official `hin` */
const TERMINAL_HOST_DIED_MSG =
  "This session's terminal host process died (the conversation is saved)"
/** Official `gin` */
const TERMINAL_HOST_DIED_EXEC_MSG =
  "This command's terminal host process died \u2014 its output is gone and the command was not run again"
/** Official `yJn` */
const NO_RESPONSE_MSG = "Session isn't responding"
/** Official `Yn` */
const ENOJOB_PROBE_MSG =
  'ENOJOB: probe found no handle \u2014 worker retired or settled'
const MAX_ATTACH_RECONNECT_ATTEMPTS = 5

export type AttachHandlerDeps = {
  resolvePrefix?: (
    prefix: string,
  ) => Promise<
    | { ok: true; short: string }
    | { ok: false; kind: 'none' | 'ambiguous'; matches: string[] }
  >
  listAllJobs?: () => Promise<
    Array<{ short: string; state: import('./jobState.js').BgJobState }>
  >
  readBgJobState?: (short: string) => import('./jobState.js').BgJobState | null
  ensureDaemon?: (opts: {
    forceTransient?: boolean
    mayPromptInstall?: boolean
  }) => Promise<{ ok: boolean; reason?: string }>
  probeJobAlive?: (
    short: string,
  ) => Promise<{ alive: boolean; present: boolean; daemonUp: boolean }>
  attachToSession?: (
    short: string,
  ) => Promise<import('./clientAttach.js').AttachResult>
  wakeJob?: (
    short: string,
  ) => Promise<import('./forceRespawnJob.js').ForceRespawnResult>
  listLegacySessions?: () => Promise<SessionEntry[]>
  attachLegacySession?: (
    session: SessionEntry,
  ) => Promise<DetachAttachResult | undefined>
  openAgentsView?: () => Promise<void>
  writeStdout?: (s: string) => void
  writeStderr?: (s: string) => void
  sleepMs?: (ms: number) => Promise<void>
  maxTransientWaitMs?: number
  env?: NodeJS.ProcessEnv
  stdinIsTTY?: boolean
  stdoutIsTTY?: boolean
  stderrIsTTY?: boolean
}

/**
 * Official 2.1.337 `bt(e)` (`chunk-axvh6h4t.js@64059`): prevent a background
 * session's own non-TTY subcommand from attaching to itself.
 */
export function isOwnDaemonJob(
  short: string,
  env: NodeJS.ProcessEnv = process.env,
  stdinIsTTY: boolean = process.stdin.isTTY === true,
): boolean {
  if (stdinIsTTY) return false
  const isChildSession =
    isEnvTruthy(env.CLAUDE_CODE_CHILD_SESSION) || isEnvTruthy(env.CLAUDECODE)
  const jobDir = env.CLAUDE_JOB_DIR
  return isChildSession && jobDir !== undefined && basename(jobDir) === short
}

async function logAttachBad(
  errorCode: string,
  extra?: Record<string, string | number | boolean>,
): Promise<void> {
  await logEventAsync('tengu_feature_bad', {
    feature_name: CLI_BG_ATTACH,
    error_code:
      errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...extra,
  }).catch(() => {})
}

async function logAttachOk(
  extra?: Record<string, string | number | boolean>,
): Promise<void> {
  await logEventAsync('tengu_feature_ok', {
    feature_name: CLI_BG_ATTACH,
    ...extra,
  }).catch(() => {})
}

type DaemonAttachResolution =
  | { kind: 'matched'; short: string; byName: boolean; nameLines: string }
  | { kind: 'ambiguous'; matches: string[] }
  | { kind: 'name_conflict'; message: string }
  | { kind: 'none' }

/**
 * Official 2.1.337 `Be` for `claude attach <id|name>` — resolve by 8-hex ID
 * prefix first, then by session name across daemon bg jobs.
 */
async function resolveDaemonBgJobForAttach(
  target: string,
  deps?: AttachHandlerDeps,
): Promise<DaemonAttachResolution> {
  const resolvePrefix =
    deps?.resolvePrefix ??
    (async p => {
      const { resolveJobShortByPrefix } = await import('./deleteJob.js')
      return resolveJobShortByPrefix(p)
    })

  const resolved = await resolvePrefix(target)
  if (resolved.ok) {
    return {
      kind: 'matched',
      short: resolved.short,
      byName: false,
      nameLines: '',
    }
  }
  if (resolved.kind === 'ambiguous') {
    return { kind: 'ambiguous', matches: resolved.matches }
  }

  const trimmedLower = target.trim().toLowerCase()
  const canTryName = !HEX_PREFIX_RE.test(trimmedLower)
  if (!canTryName) {
    return { kind: 'none' }
  }

  const { isBhSettled, isTerminalState, listAllJobs } = await import(
    './jobState.js'
  )
  const jobs = await (deps?.listAllJobs
    ? deps.listAllJobs()
    : listAllJobs()
  ).catch(() => [])
  const ranked = jobs
    .filter(j => JOB_SHORT_ID_RE.test(j.short))
    .map(j => ({
      id: j.short,
      state: j.state,
      rank: rankJobNameMatch(j.state, trimmedLower),
    }))
    .filter(j => j.rank !== 0)

  if (ranked.length === 0) {
    return { kind: 'none' }
  }

  const hasNameMatch = ranked.some(j => j.rank === 2 || j.rank === 3)
  const isFinished = (s: (typeof ranked)[number]['state']) =>
    isTerminalState(s) && !(s.state === 'done' && isBhSettled(s))
  const candidates = ranked.filter(j => j.rank !== 1 || !isFinished(j.state))
  if (candidates.length === 1 && hasNameMatch) {
    const { id, state } = candidates[0]!
    const others = ranked
      .filter(j => j.id !== id)
      .sort((a, b) => {
        const at = a.state.firstTerminalAt ?? ''
        const bt = b.state.firstTerminalAt ?? ''
        if (at !== bt) return at < bt ? 1 : -1
        return a.id < b.id ? -1 : 1
      })
    const shown = others
      .slice(0, MAX_TASK_TEXT_NOTES)
      .map(
        j =>
          `  ${j.id}  ${sanitizeJobPreview(j.state.name || (j.state as { displayIntent?: string }).displayIntent || j.state.intent)}\n`,
      )
    const more = others.length - shown.length
    const extra =
      others.length > 0
        ? `The task text of ${others.length} finished ${others.length === 1 ? 'session' : 'sessions'} has '${sanitizeJobPreview(target)}' too:\n${shown.join('')}${more > 0 ? `  \u2026 and ${more} more\n` : ''}`
        : ''
    const nameLines = `Session ${id} \u00b7 ${sanitizeJobPreview(state.name ?? '')}\n${extra}`
    return { kind: 'matched', short: id, byName: true, nameLines }
  }

  const sorted = ranked
    .slice()
    .sort(
      (a, b) =>
        Number(a.rank === 1) - Number(b.rank === 1) || (a.id < b.id ? -1 : 1),
    )
  const shown = sorted
    .slice(0, MAX_NAME_MATCHES)
    .map(
      ({ id, state, rank }) =>
        `  ${id}  ${sanitizeJobPreview(state.name || (state as { displayIntent?: string }).displayIntent || state.intent)}${hasNameMatch && rank === 1 ? '  (task text)' : ''}\n`,
    )
  const more = ranked.length - shown.length
  const preview = sanitizeJobPreview(target)
  const header = hasNameMatch
    ? `${ranked.length} sessions match '${preview}'`
    : `No session name matches '${preview}'.\nThe task text of ${ranked.length} ${ranked.length === 1 ? 'session' : 'sessions'} has it`
  const footer = !hasNameMatch
    ? 'Use the id, or a session name.'
    : ranked.some(j => j.rank === 2)
      ? 'Use more of the name, or the id.'
      : 'Use the id.'
  return {
    kind: 'name_conflict',
    message: `${header}:\n${shown.join('')}${more > 0 ? `  \u2026 and ${more} more\n` : ''}${footer}\n`,
  }
}

function formatAttachTransientStatus(msg: string): string {
  if (msg.includes('ERESPAWNING')) {
    if (msg.includes('updated Claude Code') || /upgrad/i.test(msg)) {
      return 'Agent is updating to the new Claude Code\u2026'
    }
    if (msg.includes('stalled')) {
      return 'Session not responding \u2014 restarting it\u2026'
    }
    if (msg.includes('legacy')) {
      return 'Restarting session so you can attach\u2026'
    }
    return 'Session is restarting\u2026'
  }
  if (msg.includes('ESTARTING')) {
    return `${backgroundServiceLabel()} is starting\u2026`
  }
  return `${backgroundServiceLabel()} is restarting\u2026`
}

/**
 * Official 2.1.337 `Ne` — retry `attachToSession` across transient daemon /
 * worker restarts (`ERESPAWNING`, `ESTARTING`, or control socket ENOENT/ECONNREFUSED).
 */
async function attachWithTransientRetry(
  short: string,
  deps?: AttachHandlerDeps,
): Promise<{
  result: import('./clientAttach.js').AttachResult
  waitedMs: number
  unavailableReason?: string
}> {
  const doAttach =
    deps?.attachToSession ??
    (async s => {
      const { attachToSession } = await import('./clientAttach.js')
      return attachToSession(s)
    })
  const ensureDaemon =
    deps?.ensureDaemon ??
    (async o => {
      const { ensureDaemonRunning } = await import('./installPrompt.js')
      return ensureDaemonRunning(o)
    })
  const sleep =
    deps?.sleepMs ?? (ms => new Promise<void>(r => setTimeout(r, ms)))
  const errOut = deps?.writeStderr ?? (s => process.stderr.write(s))
  const isStderrTTY = deps?.stderrIsTTY ?? process.stderr.isTTY === true
  const maxWaitMs = deps?.maxTransientWaitMs ?? ATTACH_TRANSIENT_MAX_MS

  let shownLine = false
  let lastStatus = ''
  const showStatus = (text: string, elapsedMs: number) => {
    const secs = Math.round(elapsedMs / 1000)
    const label = secs >= 5 ? `${text} (${secs}s)` : text
    if (isStderrTTY) {
      errOut(`\r\x1B[2K${label}`)
      shownLine = true
    } else if (text !== lastStatus) {
      errOut(`${label}\n`)
    }
    lastStatus = text
  }
  const clearStatus = () => {
    if (shownLine) {
      errOut('\r\x1B[2K')
      shownLine = false
    }
  }

  let result = await doAttach(short)
  let waitedMs = 0
  try {
    for (let attempt = 0; waitedMs < maxWaitMs; attempt++) {
      const msg = result.msg
      const isRespawnOrStarting =
        msg !== undefined && ATTACH_TRANSIENT_ERR_RE.test(msg)
      const isSocketTransient =
        !isRespawnOrStarting &&
        result.outcome === 'error' &&
        msg !== undefined &&
        ATTACH_SOCKET_TRANSIENT_RE.test(msg) &&
        !APC_ERROR_CODE_RE.test(msg)
      if (msg === undefined || (!isRespawnOrStarting && !isSocketTransient)) {
        break
      }
      if (isSocketTransient) {
        const daemon = await ensureDaemon({
          forceTransient: true,
          mayPromptInstall: false,
        })
        if (!daemon.ok) {
          return {
            result,
            waitedMs,
            unavailableReason: daemon.reason ?? 'not running',
          }
        }
      }
      const delay = Math.min(2000, 250 * 2 ** attempt)
      if (
        msg.includes('ERESPAWNING') ||
        waitedMs + delay > ATTACH_TRANSIENT_STATUS_DELAY_MS
      ) {
        showStatus(formatAttachTransientStatus(msg), waitedMs)
      }
      await sleep(delay)
      waitedMs += delay
      clearStatus()
      result = await doAttach(short)
    }
  } finally {
    clearStatus()
  }

  return { result, waitedMs }
}

/**
 * Official 2.1.337 `zHc` — attach to a daemon-managed background job.
 */
async function attachDaemonBgJob(
  initialShort: string,
  byName: boolean,
  deps?: AttachHandlerDeps,
): Promise<void> {
  const errOut = deps?.writeStderr ?? (s => process.stderr.write(s))
  const env = deps?.env ?? process.env
  const stdinIsTTY = deps?.stdinIsTTY ?? process.stdin.isTTY === true
  const stdoutIsTTY = deps?.stdoutIsTTY ?? process.stdout.isTTY === true
  const ensureDaemon =
    deps?.ensureDaemon ??
    (async o => {
      const { ensureDaemonRunning } = await import('./installPrompt.js')
      return ensureDaemonRunning(o)
    })
  const probeAlive =
    deps?.probeJobAlive ??
    (async s => {
      const { probeJobAlive } = await import('./xyrRespawn.js')
      return probeJobAlive(s)
    })
  const readState =
    deps?.readBgJobState ??
    (s => {
      const { readBgJobState } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./jobState.js') as typeof import('./jobState.js')
      return readBgJobState(s)
    })
  const wakeJob =
    deps?.wakeJob ??
    (async s => {
      const { forceRespawnJob } = await import('./forceRespawnJob.js')
      return forceRespawnJob(s)
    })
  const openAgentsView = deps?.openAgentsView ?? openAgentsViewOnDetach
  const { isExecJob } = await import('./jobState.js')

  let short = initialShort
  let waitedTransientMs = 0
  const meta = (): Record<string, string | number | boolean> | undefined =>
    waitedTransientMs > 0 || byName
      ? {
          ...(waitedTransientMs > 0
            ? { waited_transient_ms: waitedTransientMs }
            : {}),
          ...(byName ? { by_name: true } : {}),
        }
      : undefined

  const failUnavailable = async (prefix: string, reason: string) => {
    await logAttachBad('daemon_unavailable', meta())
    errOut(
      `${prefix} \u2014 ${backgroundServiceLabel()} is unavailable (${reason})${respawnStatusHint()}\n`,
    )
    process.exitCode = 1
  }

  const failOwnSession = async () => {
    await logAttachBad('own_session', meta())
    errOut(
      `Session ${short} can't be opened from one of its own commands. Open it from a terminal, or run \`claude logs ${short}\` to read its output.\n`,
    )
    process.exitCode = 1
  }

  if (isOwnDaemonJob(short, env, stdinIsTTY)) {
    await failOwnSession()
    return
  }

  const daemon = await ensureDaemon({
    forceTransient: true,
    mayPromptInstall: false,
  })
  if (!daemon.ok) {
    await failUnavailable("Couldn't attach", daemon.reason ?? 'not running')
    return
  }

  let attachResult: import('./clientAttach.js').AttachResult
  const initialProbe = await probeAlive(short).catch(() => ({
    alive: false,
    present: true,
    daemonUp: false,
  }))
  if (initialProbe.daemonUp && !initialProbe.present) {
    attachResult = { outcome: 'error', msg: ENOJOB_PROBE_MSG }
  } else {
    const attempt = await attachWithTransientRetry(short, deps)
    attachResult = attempt.result
    waitedTransientMs += attempt.waitedMs
    if (attempt.unavailableReason !== undefined) {
      await failUnavailable("Couldn't attach", attempt.unavailableReason)
      return
    }
  }

  // Official `zHc` ENOJOB fallback: handle crash-loop fail state, name-only
  // guard, or wake/respawn an exited/settled session by ID.
  if (
    attachResult.outcome === 'error' &&
    attachResult.msg?.includes('ENOJOB')
  ) {
    const state = readState(short)
    const isExec = state !== null && isExecJob(state)
    const reapedWhileUnattended =
      state?.state === 'failed' &&
      !isExec &&
      (state.reapedMidWorkAt !== undefined ||
        state.reapedUnsettledAt !== undefined)
    const terminalHostDied =
      state?.state === 'failed' &&
      !isExec &&
      state.detail === TERMINAL_HOST_DIED_DETAIL

    if (
      state?.state === 'failed' &&
      !reapedWhileUnattended &&
      !terminalHostDied
    ) {
      await logAttachBad('wake_failed_state', meta())
      errOut(
        `Session ${short} can't start \u2014 ${sanitizeDaemonControlError(state.detail) || 'it crashed repeatedly'}\n`,
      )
      process.exitCode = 1
      return
    }

    if (byName) {
      await logAttachBad('wake_needs_id', meta())
      errOut(
        `The background service has no process for session ${short}.\nA name opens only a running session. Use the id: \`claude attach ${short}\`\n`,
      )
      process.exitCode = 1
      return
    }

    if (reapedWhileUnattended) {
      errOut(
        `Session ${short} was interrupted while unattended \u2014 resuming it\u2026\n`,
      )
    } else if (terminalHostDied) {
      errOut(
        `Session ${short}'s terminal host died \u2014 restarting it on a fresh one\u2026\n`,
      )
    } else if (state?.deadEpochReapedAt !== undefined && !isExec) {
      errOut(
        `Session ${short} ended while the background service was off; looking for its saved conversation to resume\u2026\n`,
      )
    } else {
      errOut(`Waking session ${short}\u2026\n`)
    }

    const woken = await wakeJob(short).catch(
      (err): import('./forceRespawnJob.js').ForceRespawnResult => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    )
    if (woken.ok || ('alive' in woken && woken.alive)) {
      if (woken.ok && woken.short && woken.short !== short) {
        errOut(`Session moved to ${woken.short}\n`)
        short = woken.short
        if (isOwnDaemonJob(short, env, stdinIsTTY)) {
          await failOwnSession()
          return
        }
      }
      const retryAttempt = await attachWithTransientRetry(short, deps)
      attachResult = retryAttempt.result
      waitedTransientMs += retryAttempt.waitedMs
      if (retryAttempt.unavailableReason !== undefined) {
        await failUnavailable("Couldn't attach", retryAttempt.unavailableReason)
        return
      }
    } else {
      await logAttachBad(
        reapedWhileUnattended ? 'wake_after_reap_failed' : 'wake_failed',
        meta(),
      )
      const wakeErr = 'error' in woken ? woken.error : 'respawn failed'
      errOut(
        reapedWhileUnattended
          ? `Couldn't resume ${short} after the interruption \u2014 ${wakeErr}\n`
          : `Couldn't wake ${short} \u2014 ${wakeErr}\n`,
      )
      process.exitCode = 1
      return
    }
  }

  // Reconnect loop if the socket dropped while the daemon worker is still present.
  let reconnectAttempts = 0
  while (
    attachResult.outcome === 'disconnected' &&
    reconnectAttempts < MAX_ATTACH_RECONNECT_ATTEMPTS
  ) {
    reconnectAttempts++
    const recheckDaemon = await ensureDaemon({
      forceTransient: true,
      mayPromptInstall: false,
    })
    if (!recheckDaemon.ok) {
      await failUnavailable(
        `Couldn't reconnect to ${short}`,
        recheckDaemon.reason ?? 'not running',
      )
      return
    }
    const probe = await probeAlive(short).catch(() => ({
      alive: false,
      present: false,
      daemonUp: true,
    }))
    if (probe.daemonUp && !probe.present) {
      break
    }
    errOut(`Reconnecting to ${short}\u2026\n`)
    const reconnect = await attachWithTransientRetry(short, deps)
    attachResult = reconnect.result
    waitedTransientMs += reconnect.waitedMs
    if (reconnect.unavailableReason !== undefined) {
      await failUnavailable(
        `Couldn't reconnect to ${short}`,
        reconnect.unavailableReason,
      )
      return
    }
    if (
      attachResult.outcome === 'error' &&
      attachResult.msg?.includes('ENOJOB')
    ) {
      attachResult = { outcome: 'disconnected' }
      break
    }
  }

  if (
    attachResult.outcome === 'detached' &&
    attachResult.msg &&
    (ATTACH_STALLED_RE.test(attachResult.msg) ||
      ATTACH_TRANSIENT_ERR_RE.test(attachResult.msg))
  ) {
    await logAttachBad(
      ATTACH_STALLED_RE.test(attachResult.msg)
        ? 'stalled'
        : 'transient_exhausted',
      meta(),
    )
    errOut(
      `${attachResult.msg.replace(/^E(STALLED|RESPAWNING|STARTING|UNVERIFIED|HOSTDEAD):\s*/, '')}\n`,
    )
    process.exitCode = 1
    return
  }

  if (shouldOpenAgentsViewOnDetach(attachResult, stdoutIsTTY, stdinIsTTY)) {
    await logAttachOk(meta())
    process.env.CLAUDE_AGENTS_SELECT = short
    await openAgentsView()
    process.exitCode = 0
    return
  }

  if (attachResult.outcome === 'detached' && attachResult.msg) {
    errOut(`${attachResult.msg.replace(ATTACH_KICKED_PREFIX_RE, '')}\n`)
  }

  if (attachResult.outcome === 'disconnected') {
    const finalState = readState(short)
    if (
      finalState?.state === 'failed' &&
      finalState.detail === TERMINAL_HOST_DIED_DETAIL
    ) {
      errOut(
        `Session ${short}'s terminal host died \u2014 run \`claude attach ${short}\` again to restart it on a fresh host.\n`,
      )
    } else if (finalState?.state === 'done') {
      errOut(
        `Session ${short} has exited \u2014 run \`claude attach ${short}\` to resume it.\n`,
      )
    } else {
      const detail =
        finalState?.state === 'failed' && finalState.detail
          ? ` (${sanitizeDaemonControlError(finalState.detail)})`
          : ''
      errOut(`Session ${short} has exited${detail}.\n`)
    }
  }

  if (attachResult.outcome === 'error') {
    const isHostDead = attachResult.msg?.startsWith('EHOSTDEAD:') ?? false
    const isNoResponse = attachResult.msg?.startsWith('ENORESPONSE:') ?? false
    const finalState = isHostDead || isNoResponse ? readState(short) : null
    const isExec = finalState !== null && isExecJob(finalState)
    const friendly = isHostDead
      ? isExec
        ? `${TERMINAL_HOST_DIED_EXEC_MSG}.`
        : `${TERMINAL_HOST_DIED_MSG} \u2014 run \`claude attach ${short}\` again to restart it on a fresh host.`
      : isNoResponse
        ? isExec
          ? `${NO_RESPONSE_MSG} \u2014 \`claude stop ${short}\` stops it (it runs a shell command, which is not run again for you).`
          : `${NO_RESPONSE_MSG} \u2014 \`claude stop ${short}\`, then \`claude attach ${short}\` restarts it (the conversation is saved).`
        : attachResult.msg?.includes('ERESPAWNING')
          ? 'Session is restarting after an update \u2014 try again in a moment.'
          : attachResult.msg &&
              (ATTACH_SOCKET_TRANSIENT_RE.test(attachResult.msg) ||
                /ESTARTING/.test(attachResult.msg))
            ? `${backgroundServiceLabel()} is restarting \u2014 try again in a moment.`
            : (attachResult.msg ?? 'unknown')
    errOut(`Couldn't attach to ${short} \u2014 ${friendly}\n`)
    await logAttachBad(
      isHostDead
        ? 'host_dead'
        : isNoResponse
          ? 'no_response'
          : 'transient_exhausted',
      meta(),
    )
    process.exitCode = 1
    return
  }

  await logAttachOk(meta())
  process.exitCode = 0
}

/**
 * Legacy tmux / detached session attach path (fallback when no daemon bg job
 * matches the target).
 */
async function attachLegacySessionEntry(
  session: SessionEntry,
  deps?: AttachHandlerDeps,
): Promise<void> {
  const stdoutIsTTY = deps?.stdoutIsTTY ?? process.stdout.isTTY === true
  const stdinIsTTY = deps?.stdinIsTTY ?? process.stdin.isTTY === true
  const openAgentsView = deps?.openAgentsView ?? openAgentsViewOnDetach
  const engineType = resolveSessionEngine(session)

  try {
    let attachResult: DetachAttachResult | undefined
    if (deps?.attachLegacySession) {
      attachResult = await deps.attachLegacySession(session)
    } else if (engineType === 'tmux') {
      const { TmuxEngine } = await import('./bg/engines/tmux.js')
      const tmux = new TmuxEngine()
      if (!(await tmux.available())) {
        console.error(
          'tmux is no longer available. Cannot attach to tmux session.',
        )
        process.exitCode = 1
        return
      }
      attachResult = await tmux.attach(session)
    } else {
      const { DetachedEngine } = await import('./bg/engines/detached.js')
      const detached = new DetachedEngine()
      attachResult = await detached.attach(session)
    }

    // Official GCp: after interactive APC/log-tail detach, open AgentsView with
    // CLAUDE_AGENTS_SELECT so the detached session is pre-selected.
    if (
      attachResult &&
      shouldOpenAgentsViewOnDetach(attachResult, stdoutIsTTY, stdinIsTTY)
    ) {
      process.env.CLAUDE_AGENTS_SELECT = session.sessionId
      await openAgentsView()
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exitCode = 1
  }
}

/**
 * `claude daemon kill <target>` — kill a session.
 */
export async function killHandler(target: string | undefined): Promise<void> {
  const sessions = await listLiveSessions()

  if (!target) {
    if (sessions.length === 0) {
      console.log('No active sessions to kill.')
      return
    }
    console.log('Specify a session to kill:')
    for (const s of sessions) {
      const label = s.name ? `${s.name} (${s.sessionId})` : s.sessionId
      console.log(`  ${label}  PID=${s.pid}`)
    }
    return
  }

  const session = findSession(sessions, target)
  if (!session) {
    console.error(`Session not found: ${target}`)
    process.exitCode = 1
    return
  }

  console.log(`Killing session ${session.sessionId} (PID: ${session.pid})...`)

  try {
    process.kill(session.pid, 'SIGTERM')
  } catch {
    console.log('Session already exited.')
    return
  }

  await new Promise(resolve => setTimeout(resolve, 2000))

  if (isProcessRunning(session.pid)) {
    try {
      process.kill(session.pid, 'SIGKILL')
      console.log('Session force-killed.')
    } catch {
      console.log('Session exited during grace period.')
    }
  } else {
    console.log('Session stopped.')
  }

  const pidFile = join(getSessionsDir(), `${session.pid}.json`)
  void unlink(pidFile).catch(() => {})
}

export type StopBgJobHandlerDeps = {
  resolvePrefix?: (
    prefix: string,
  ) => Promise<
    | { ok: true; short: string }
    | { ok: false; kind: 'none' | 'ambiguous'; matches?: string[] }
  >
  listAllJobs?: () => Promise<
    Array<{ short: string; state: import('./jobState.js').BgJobState }>
  >
  killJob?: (
    short: string,
    opts?: { state?: { state: string; tempo?: string } },
  ) => Promise<{ confirmed: boolean; error?: string }>
  readState?: (
    short: string,
  ) =>
    | import('./jobState.js').BgJobState
    | { state: string; tempo?: string; worktreePath?: string }
    | null
  writeState?: (
    short: string,
    state: import('./jobState.js').BgJobState,
  ) => void
  writeStdout?: (s: string) => void
  writeStderr?: (s: string) => void
}

/**
 * Official 2.1.335 (#27) & 2.1.337 (`KHc` @ `chunk-axvh6h4t.js@74163`) —
 * `claude stop <id|name>` handler with name lookup, guaranteed stdout/stderr
 * status, `process.exitCode = 1` when kill cannot be confirmed, and terminal
 * `state.json` write after confirmed stop.
 */
export async function stopBgJobHandler(
  target: string | undefined,
  deps?: StopBgJobHandlerDeps,
): Promise<void> {
  const out = deps?.writeStdout ?? (s => process.stdout.write(s))
  const errOut = deps?.writeStderr ?? (s => process.stderr.write(s))
  if (target === '--help' || target === '-h') {
    out(
      `Usage: claude stop <id>\n\n  Stop a running background session. Its worktree and conversation are kept: run 'claude rm <id>' to remove the worktree and session.\n`,
    )
    process.exitCode = 0
    return
  }
  if (target?.startsWith('-')) {
    errOut(`unknown option '${target}'\nUsage: claude stop <id>\n`)
    process.exitCode = 1
    return
  }
  if (!target) {
    errOut('Usage: claude stop <id>\n')
    process.exitCode = 1
    return
  }

  let short: string
  if (deps?.resolvePrefix && !deps.listAllJobs) {
    const resolved = await deps.resolvePrefix(target)
    if (!resolved.ok) {
      if (resolved.kind === 'none') {
        errOut(`No job matching '${target}'\n`)
      } else {
        errOut(
          `Ambiguous prefix '${target}', matches: ${(resolved.matches ?? []).join(', ')}\n`,
        )
      }
      process.exitCode = 1
      return
    }
    short = resolved.short
  } else {
    const resolution = await resolveDaemonBgJobForAttach(target, {
      resolvePrefix: deps?.resolvePrefix
        ? async p => {
            const r = await deps.resolvePrefix!(p)
            if (r.ok) return r
            return { ok: false, kind: r.kind, matches: r.matches ?? [] }
          }
        : undefined,
      listAllJobs: deps?.listAllJobs,
    })
    if (resolution.kind === 'ambiguous') {
      errOut(
        `Ambiguous prefix '${target}', matches: ${resolution.matches.join(', ')}\n`,
      )
      process.exitCode = 1
      return
    }
    if (resolution.kind === 'name_conflict') {
      errOut(resolution.message)
      process.exitCode = 1
      return
    }
    if (resolution.kind === 'none') {
      errOut(`No job matching '${target}'\n`)
      process.exitCode = 1
      return
    }
    if (resolution.byName && resolution.nameLines) {
      errOut(resolution.nameLines)
    }
    short = resolution.short
  }

  const readState =
    deps?.readState ??
    (s => {
      const { readBgJobState } =
        require('./jobState.js') as typeof import('./jobState.js')
      return readBgJobState(s)
    })
  const initialState = readState(short)
  const killJob =
    deps?.killJob ??
    (async (s, o) => {
      const { killJobConfirmed } = await import('./xyrRespawn.js')
      return killJobConfirmed(s, o)
    })
  const { confirmed, error } = await killJob(short, {
    state: initialState ?? undefined,
  })
  if (!confirmed) {
    errOut(
      error
        ? `couldn't confirm ${short} was stopped \u2014 ${error}\n`
        : `couldn't confirm ${short} was stopped \u2014 the background service may be restarting. Try again in a moment.\n`,
    )
    process.exitCode = 1
    return
  }
  out(`stopped ${short}\n`)

  // Official 2.1.337 `KHc`: re-read state.json and write terminal `stopped`
  // state if the worker did not already record a terminal state before exit.
  const latestState = readState(short)
  const { isTerminalState, writeBgJobState } = await import('./jobState.js')
  const writeState = deps?.writeState ?? writeBgJobState
  if (
    latestState &&
    !isTerminalState(latestState as import('./jobState.js').BgJobState)
  ) {
    const nowIso = new Date().toISOString()
    const current = latestState as import('./jobState.js').BgJobState
    const terminalState: import('./jobState.js').BgJobState = {
      ...current,
      state: 'stopped',
      detail: 'stopped',
      tempo: 'idle',
      needs: undefined,
      block: undefined,
      inFlight: undefined,
      updatedAt: nowIso,
      firstTerminalAt: current.firstTerminalAt ?? nowIso,
    }
    try {
      writeState(short, terminalState)
    } catch (writeErr) {
      logForDebugging(
        `bg stop terminal write failed: ${errorMessage(writeErr)}`,
        { level: 'warn' },
      )
    }
  }

  const displayState = latestState ?? initialState
  if (displayState?.worktreePath) {
    out(
      `  worktree kept at ${displayState.worktreePath}\n  run 'claude rm ${short}' to remove the worktree and session\n`,
    )
  }
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/
const WORKTREE_DIGEST_RE = /^[0-9a-f]{32}$/

const RM_USAGE =
  'Usage: claude rm <id> [--discard-unpushed <commit>@<worktree-id>] [--force-remove-worktree <worktree-id>]\n'
const RM_HELP = `${RM_USAGE}
  If it's safe, remove a background session from the list and delete its worktree. Its conversation is kept: \`claude --resume\` lists it. Unlike \`stop\`, works on already-exited sessions.
  --discard-unpushed <commit>@<worktree-id>  also discard the worktree's unpushed commits (and any uncommitted changes) while it is still the same worktree at that commit \u2014 pass the value a previous 'claude rm <id>' reported
  --force-remove-worktree <worktree-id>      delete the worktree directory even though the WorktreeRemove hook or git couldn't remove it \u2014 pass the value a previous 'claude rm <id>' reported
`

export type RmDiscardUnpushedToken = {
  headSha: string
  worktreeDigest: string
}

export type ParsedRmArgs = {
  target?: string
  discardUnpushed?: RmDiscardUnpushedToken
  forceRemoveWorktree?: string
  extraArgs: string[]
  help: boolean
  error?: string
}

/**
 * Official 2.1.337 `qHc` (`chunk-axvh6h4t.js@76296`) argument parser for
 * `claude rm <id> [--discard-unpushed <sha>@<digest>] [--force-remove-worktree <digest>]`.
 * Accepts both `@` (official 2.1.337) and `:` as the `<headSha>/<worktreeDigest>` separator.
 */
export function parseRmArgs(argv: readonly string[]): ParsedRmArgs {
  let target: string | undefined
  let discardUnpushed: RmDiscardUnpushedToken | undefined
  let forceRemoveWorktree: string | undefined
  let error: string | undefined
  const extraArgs: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === '--help' || token === '-h') {
      return { help: true, extraArgs }
    }
    if (
      token === '--discard-unpushed' ||
      token.startsWith('--discard-unpushed=')
    ) {
      const raw = (
        token === '--discard-unpushed'
          ? (argv[++i] ?? '')
          : token.slice('--discard-unpushed='.length)
      ).toLowerCase()
      const sep = raw.includes('@') ? '@' : raw.includes(':') ? ':' : null
      const parts = sep ? raw.split(sep) : []
      const [headSha, worktreeDigest, ...rest] = parts
      if (
        rest.length > 0 ||
        !headSha ||
        !COMMIT_SHA_RE.test(headSha) ||
        !worktreeDigest ||
        !WORKTREE_DIGEST_RE.test(worktreeDigest)
      ) {
        error =
          "option '--discard-unpushed' takes the <commit>@<worktree-id> value shown by a previous 'claude rm <id>' refusal\n"
        break
      }
      discardUnpushed = { headSha, worktreeDigest }
      continue
    }
    if (
      token === '--force-remove-worktree' ||
      token.startsWith('--force-remove-worktree=')
    ) {
      const raw = (
        token === '--force-remove-worktree'
          ? (argv[++i] ?? '')
          : token.slice('--force-remove-worktree='.length)
      ).toLowerCase()
      if (!WORKTREE_DIGEST_RE.test(raw)) {
        error =
          "option '--force-remove-worktree' takes the <worktree-id> value shown by a previous 'claude rm <id>' refusal\n"
        break
      }
      forceRemoveWorktree = raw
      continue
    }
    if (token.startsWith('-')) {
      error = `unknown option '${token}'\n`
      break
    }
    if (target === undefined) {
      target = token
    } else {
      extraArgs.push(token)
    }
  }

  return {
    target,
    discardUnpushed,
    forceRemoveWorktree,
    extraArgs,
    help: false,
    error,
  }
}

export type RmHandlerDeps = {
  resolvePrefix?: (
    prefix: string,
  ) => Promise<
    | { ok: true; short: string }
    | { ok: false; kind: 'none' | 'ambiguous'; matches: string[] }
  >
  readState?: (short: string) => { worktreePath?: string } | null
  deleteJob?: (
    short: string,
    opts?: {
      force?: boolean
      discardUnpushed?: RmDiscardUnpushedToken
      forceRemoveWorktree?: string
    },
  ) => Promise<import('./deleteJob.js').DeleteJobResult>
  writeStdout?: (s: string) => void
  writeStderr?: (s: string) => void
}

/**
 * densable gJ_ / Official 2.1.337 `qHc` — `claude rm <id>` / `claude daemon rm <id>`.
 * Delete a background job + worktree via C2e (deleteJob), forwarding
 * `--discard-unpushed` and `--force-remove-worktree`.
 */
export async function rmHandler(
  target: string | undefined,
  extraArgs: readonly string[] = [],
  deps?: RmHandlerDeps,
): Promise<void> {
  const out = deps?.writeStdout ?? (s => process.stdout.write(s))
  const errOut = deps?.writeStderr ?? (s => process.stderr.write(s))
  const argv = target === undefined ? [...extraArgs] : [target, ...extraArgs]
  const parsed = parseRmArgs(argv)

  if (parsed.help) {
    out(RM_HELP)
    process.exitCode = 0
    return
  }
  if (parsed.error !== undefined || !parsed.target) {
    errOut(`${parsed.error ?? ''}${RM_USAGE}`)
    process.exitCode = 1
    return
  }

  const { resolveJobShortByPrefix, deleteJob, formatKeptWorktreeReason } =
    await import('./deleteJob.js')
  const { readBgJobState } = await import('./jobState.js')

  const resolvePrefix = deps?.resolvePrefix ?? resolveJobShortByPrefix
  const resolved = await resolvePrefix(parsed.target)
  if (!resolved.ok) {
    if (resolved.kind === 'none') {
      errOut(`No job matching '${parsed.target}'\n`)
    } else {
      errOut(
        `Ambiguous prefix '${parsed.target}', matches: ${resolved.matches.join(', ')}\n`,
      )
    }
    process.exitCode = 1
    return
  }

  const short = resolved.short
  const state = deps?.readState ? deps.readState(short) : readBgJobState(short)
  const shouldForce = Boolean(
    parsed.discardUnpushed || parsed.forceRemoveWorktree,
  )
  const result = deps?.deleteJob
    ? await deps.deleteJob(short, {
        ...(shouldForce ? { force: true } : {}),
        ...(parsed.discardUnpushed !== undefined
          ? { discardUnpushed: parsed.discardUnpushed }
          : {}),
        ...(parsed.forceRemoveWorktree !== undefined
          ? { forceRemoveWorktree: parsed.forceRemoveWorktree }
          : {}),
      })
    : await deleteJob(short, shouldForce ? { force: true } : undefined)

  if (!result.removed) {
    if (result.keptWorktree) {
      // densable: kept ${n} — worktree ${Kjo(c,u)}
      const followUp =
        result.keptReason === 'unverified' ||
        result.keptReason === 'shared_record'
          ? `if you don't need its contents, remove the directory, then run 'claude rm ${short}' again.`
          : result.keptReason === 'identity_changed'
            ? `retry the delete (the directory's resolution changed while it was being verified), then run 'claude rm ${short}' again if it recurs.`
            : result.keptReason === 'records_unreadable'
              ? `retry once sibling records are readable (see ~/.claude/jobs), then run 'claude rm ${short}' again.`
              : result.keptReason === 'occupied'
                ? `exit the Claude Code session using that directory (shown above; or 'claude stop <id>' if it is a background session), then run 'claude rm ${short}' again.`
                : result.keptReason === 'in_use' ||
                    result.keptReason === 'live_lock'
                  ? `wait for that session to finish (or stop it), then run 'claude rm ${short}' again.`
                  : `resolve that (commit/push, or remove the worktree), then run 'claude rm ${short}' again.`
      out(
        `kept ${short} \u2014 worktree ${formatKeptWorktreeReason(result.keptReason, result.keptErrorSummary)}\n  worktree kept at ${result.keptWorktree}\n  ${followUp}\n`,
      )
      process.exitCode = 1
      return
    }
    errOut(
      `couldn't remove ${short} \u2014 ${result.error ?? 'the background service may be restarting. Try again in a moment.'}\n`,
    )
    process.exitCode = 1
    return
  }

  // Official 2.1.323 #2191: removed ${n} from the list [+ worktree left / worktree path]
  let msg = `removed ${short} from the list`
  if (result.leftWorktreeDir) {
    msg += `\n  worktree directory left at ${result.leftWorktreeDir} (git no longer recognized it)`
  } else if (state?.worktreePath) {
    msg += `\n  worktree: ${state.worktreePath}`
  }
  out(`${msg}\n`)
}

/**
 * densable f6e @185027644 (gold-e #41, sibling of gP sha=a2f4140d2c371f17).
 * Gold: `if (e === undefined) return false` then G5/Xpe then true.
 * G5/Xpe kind-allowlist bodies are ABSENT — do not invent.
 * Local nullish / non-function = no host (query_setup uses `?? null`).
 */
export function f6e(requestDialog: unknown): boolean {
  if (requestDialog == null) return false
  return typeof requestDialog === 'function'
}

/**
 * densable gP @185027702 sha=a2f4140d2c371f17 — `lp(e)&&!cjt(Xe(e))&&Gce()&&f6e(t)`.
 * lp/cjt/Xe/Gce stay in leftover fableConsent; this leftover only adds f6e(t).
 * Caller is `if (gP(zr, ct.requestDialog))`. --bg never arms a host, so gP
 * is false: no fable credit prompt, no abort.
 */
export function gP(_model: unknown, requestDialog: unknown): boolean {
  return f6e(requestDialog)
}

/**
 * Official 2.1.326 #323 (`Gt`): extract all `--add-dir` directory values
 * appearing before `--` (supporting both `--add-dir=path` and variadic
 * `--add-dir path1 path2`).
 */
export function extractAddDirValues(argv: readonly string[]): string[] {
  const values: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === '--') break
    if (token.startsWith('--add-dir=')) {
      const val = token.slice('--add-dir='.length)
      if (val) values.push(val)
      continue
    }
    if (token === '--add-dir') {
      let end = i + 1
      while (
        end < argv.length &&
        argv[end] !== '--' &&
        !looksLikeOption(argv[end]!)
      ) {
        values.push(argv[end]!)
        end++
      }
      i = end - 1
      continue
    }
    i = lastValueSlot(argv, i)
  }
  return values
}

/**
 * Official 2.1.327 (#511/#512): rewrite `--add-dir` entries forwarded into a
 * `--bg` child (worktree or non-worktree) via `rewriteAddDirForBgWorktree`.
 */
export function rewriteBgAddDirArgv(
  argv: readonly string[],
  launchCwd: string,
  isWorktree: boolean,
): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === '--') {
      out.push(...argv.slice(i))
      break
    }
    if (token.startsWith('--add-dir=')) {
      const val = token.slice('--add-dir='.length)
      out.push(
        val
          ? `--add-dir=${rewriteAddDirForBgWorktree(val, launchCwd, isWorktree)}`
          : token,
      )
      continue
    }
    if (token === '--add-dir') {
      out.push(token)
      let end = i + 1
      while (
        end < argv.length &&
        argv[end] !== '--' &&
        !looksLikeOption(argv[end]!)
      ) {
        out.push(rewriteAddDirForBgWorktree(argv[end]!, launchCwd, isWorktree))
        end++
      }
      i = end - 1
      continue
    }
    const end = lastValueSlot(argv, i)
    for (let j = i; j <= end && j < argv.length; j++) {
      out.push(argv[j]!)
    }
    i = end
  }
  return out
}

/**
 * Official 2.1.326 #323 (`jn`): return the formatted description of the first
 * untrusted `--add-dir` folder in `argv`, or `undefined` if all are trusted.
 */
export async function findUntrustedBgAddDir(
  argv: readonly string[],
): Promise<string | undefined> {
  const dirs = extractAddDirValues(argv)
  if (dirs.length === 0) return undefined
  const { untrustedAddedFolder } = await import('../utils/addDirValidation.js')
  for (const dir of dirs) {
    const untrusted = untrustedAddedFolder(dir)
    if (untrusted !== undefined) {
      return untrusted.repository === undefined
        ? untrusted.path
        : `${untrusted.path} (part of the repository at ${untrusted.repository})`
    }
  }
  return undefined
}

/**
 * `claude daemon bg [args]` / `claude --bg …` — start a background session.
 *
 * densable path: e6_ gate → xSe/Uq_ (daemon dispatch) when BG_SESSIONS + daemon.
 * Legacy engine path kept as fallback when xSe gate-ok but daemon offline and
 * engines can still start detached/tmux (non-daemon product path).
 *
 * Cross-platform engines: TmuxEngine on macOS/Linux when tmux is available,
 * DetachedEngine on Windows or when tmux is absent.
 */
export async function handleBgStart(args: string[]): Promise<void> {
  // Official Iia: strip --bg/--background before `--`, keep rest intact.
  const filteredArgs = stripBgFlags(args)

  // densable `if (gP(zr, ct.requestDialog))` — --bg has no requestDialog.
  // f6e(undefined) is false → no fable_overage_consent_prompt, no abort.
  void gP(undefined, undefined)

  // Official 2.1.326 #323 (`jn`): refuse `claude --bg` when any `--add-dir`
  // folder has not been trusted yet, since background sessions cannot prompt.
  const untrustedAddDir = await findUntrustedBgAddDir(filteredArgs)
  if (untrustedAddDir !== undefined) {
    await logEventAsync('tengu_bg_dispatch_blocked', {
      reason:
        'added_folder_untrusted' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }).catch(() => {})
    process.stderr.write(
      `Added folder not trusted: ${untrustedAddDir}. Leave out its --add-dir or, if you trust it and everything in its repository or below it, start \`claude\` there once and accept the trust prompt.\n`,
    )
    process.exitCode = 1
    return
  }

  // Official 2.1.326 #45 (`oTt`): warn when a prompt typed after `--add-dir`,
  // `--allowedTools` or another variadic list option was absorbed as a value.
  try {
    const { detectPromptReadAsOptionValue } = await import(
      '../utils/pipedHelpDetection.js'
    )
    const swallowed = detectPromptReadAsOptionValue(filteredArgs)
    if (swallowed !== undefined) {
      process.stderr.write(
        `${swallowed.problem}, so the session starts with no prompt: ${swallowed.fix}\n`,
      )
    }
  } catch {
    // non-fatal diagnostic
  }

  // Official 2.1.327 (#511/#512): rewrite `--add-dir` paths for `--bg` child
  // worktree/non-worktree launch before forwarding argv into daemon or engine.
  const launchCwd = tryProcessCwd()
  const isWorktreeLaunch =
    findRootFlagIndex(
      t => t === '--worktree' || t === '-w' || t.startsWith('--worktree='),
      filteredArgs,
    ) !== -1
  const forwardedArgs = rewriteBgAddDirArgv(
    filteredArgs,
    launchCwd,
    isWorktreeLaunch,
  )

  // densable e6_ + xSe shell (gate before any spawn). Use full argv so
  // `--print`/`bypass`/`auto` flags densable blocks are visible.
  try {
    const { gateBgSpawnArgs, xSeSpawn } = await import('./xSeSpawn.js')
    const gate = gateBgSpawnArgs(forwardedArgs)
    if (gate) {
      console.error(gate)
      process.exitCode = 1
      return
    }

    // densable Bq_/xSe: prefer daemon dispatch (source shell).
    // Full Uq_ peel happens inside xSeSpawn from argv (agent/name/resume/intent).
    const { peelUqArgv } = await import('./uqArgvPeel.js')
    const peeled = peelUqArgv(forwardedArgs)
    const isBareLaunch = hasRootFlag('--bare', forwardedArgs)
    let isApiKeyApprovedForBare: boolean | undefined
    if (isBareLaunch && process.env.ANTHROPIC_API_KEY) {
      try {
        const { isCustomApiKeyApproved } = await import('../utils/auth.js')
        isApiKeyApprovedForBare = isCustomApiKeyApproved(
          process.env.ANTHROPIC_API_KEY,
        )
      } catch {
        isApiKeyApprovedForBare = false
      }
    }
    const xse = await xSeSpawn({
      intent: peeled.intent ?? '',
      name: peeled.name,
      agent: peeled.agent,
      resumeSessionId: peeled.resumeSessionId,
      forkSession: peeled.hasForkSession ? true : undefined,
      argv: forwardedArgs,
      source: 'shell',
      extraArgs: peeled.allowlistedRespawnFlags,
      ...(isBareLaunch
        ? {
            isBareSession: true,
            isApiKeyApproved: isApiKeyApprovedForBare,
          }
        : {}),
    })
    if (xse.ok) {
      // densable xmt(short, idle?, name)
      console.log(
        formatBgHints(
          xse.short,
          xse.idle ? '(idle — waiting for input)' : undefined,
          xse.name,
        ),
      )
      if (xse.rescued) {
        console.error(
          'warning: dispatch ack timed out but worker is live (rescued)',
        )
      }
      return
    }
    // gate already handled; other hard fails surface and stop (no engine double-spawn)
    if (
      xse.reason === 'gate_blocked' ||
      xse.reason === 'short_alive' ||
      xse.reason === 'stale_short' ||
      xse.reason === 'ack_timeout'
    ) {
      console.error(xse.error)
      process.exitCode = 1
      return
    }
    // daemon offline / dispatch_write already file-fallbacked inside xSe when possible
    if (
      xse.reason === 'dispatch_write' ||
      xse.reason.includes('spawn_failed')
    ) {
      console.error(xse.error)
      process.exitCode = 1
      return
    }
    // Fall through to legacy engine only when xSe returned soft offline without write
  } catch {
    // xSe module / daemon path unavailable — legacy engine below
  }

  const engine = await selectEngine()

  // Engines without interactive TTY input (e.g. detached) require -p/--print
  // or piped input. Tmux provides a virtual terminal so it works without -p.
  // densable e6_ already blocked --print for daemon path; engine path still
  // needs -p for detached (product constraint, not densable xSe).
  if (
    !engine.supportsInteractiveInput &&
    !filteredArgs.some(a => a === '-p' || a === '--print' || a === '--pipe')
  ) {
    console.error(
      'Error: Background sessions with detached engine require -p/--print flag.\n' +
        'The detached engine has no terminal for interactive input.\n\n' +
        'Usage:\n' +
        '  claude daemon bg -p "your prompt here"\n' +
        '  echo "prompt" | claude daemon bg --pipe',
    )
    if (process.platform !== 'win32') {
      console.error(
        '\nAlternatively, install tmux for interactive background sessions:\n' +
          `  ${process.platform === 'darwin' ? 'brew install tmux' : 'sudo apt install tmux'}`,
      )
    }
    process.exitCode = 1
    return
  }

  const sessionName = `claude-bg-${randomUUID().slice(0, 8)}`
  const logPath = join(
    getClaudeConfigHomeDir(),
    'sessions',
    'logs',
    `${sessionName}.log`,
  )

  try {
    const result = await engine.start({
      sessionName,
      args: forwardedArgs,
      // densable So leftover engine: `reattachEnv: {...i, ...!exec && urr(awn())}`.
      // No exec on this path — always urr(awn()). Child engines stamp SESSION_KIND=bg.
      env: {
        ...process.env,
        ...dispatcherReattachEnv(getDispatcherAccountFromOauthToken()),
      },
      logPath,
      cwd: launchCwd,
    })

    // Official Vdt post-spawn hints.
    console.log(formatBgHints(result.sessionName))
    console.log(`  Engine: ${result.engineUsed}`)
    console.log(`  Log: ${result.logPath}`)
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exitCode = 1
  }
}

// densable t6_/r2o peel moved to daemon/uqArgvPeel.ts (full Uq_ 1:1).

function respawnStatusHint(): string {
  if (feature('DAEMON')) {
    return " \u2014 run 'claude daemon status'"
  }
  if (feature('BG_SESSIONS')) {
    return " \u2014 run 'claude daemon status'"
  }
  return ''
}

async function logRespawnBad(errorCode: string): Promise<void> {
  await logEventAsync('tengu_feature_bad', {
    feature_name: CLI_BG_RESPAWN,
    error_code:
      errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

async function logRespawnOk(): Promise<void> {
  await logEventAsync('tengu_feature_ok', { feature_name: CLI_BG_RESPAWN })
}

/**
 * Official 2.1.345 (#150) — select jobs for `claude respawn --all`:
 * - Live non-exec jobs (skipping exec jobs whose shell command already ran so
 *   commands are never repeated)
 * - Finished/terminal non-exec jobs left on an older CLI version after an update
 */
export function selectJobsForRespawnAll<
  T extends {
    short: string
    state: {
      state: string
      cliVersion?: string
      template?: string
      respawnFlags: string[]
      pid?: number
    }
  },
>(
  allJobs: readonly T[],
  currentVersion: string,
  isTerminal: (state: T['state']) => boolean,
  isExec: (state: T['state']) => boolean,
): {
  liveToRespawn: T[]
  finishedOldVersion: T[]
  skippedExec: T[]
} {
  const liveToRespawn: T[] = []
  const finishedOldVersion: T[] = []
  const skippedExec: T[] = []
  for (const job of allJobs) {
    if (isExec(job.state)) {
      skippedExec.push(job)
      continue
    }
    if (!isTerminal(job.state)) {
      liveToRespawn.push(job)
    } else if (
      job.state.cliVersion !== undefined &&
      job.state.cliVersion !== currentVersion
    ) {
      finishedOldVersion.push(job)
    }
  }
  return { liveToRespawn, finishedOldVersion, skippedExec }
}

/**
 * Restarts background jobs onto the current binary. Does not attach.
 */
export async function respawnHandler(
  target: string | undefined,
): Promise<void> {
  if (target === '--help' || target === '-h') {
    process.stdout.write(
      'Usage: claude respawn <id>|--all\n\n  Restart a background session (or all of them) so it picks up the current Claude binary.\n',
    )
    process.exitCode = 0
    return
  }
  if (target?.startsWith('-') && target !== '--all') {
    process.stderr.write(
      `unknown option '${target}'\nUsage: claude respawn <id>|--all\n`,
    )
    process.exitCode = 1
    return
  }
  if (!target) {
    process.stderr.write('usage: claude respawn <id>|--all\n')
    process.exitCode = 1
    return
  }

  if (target !== '--all') {
    const { listAllJobs } = await import('./jobState.js')
    const jobs = await listAllJobs().catch(() => [])
    const matches = jobs
      .map(j => j.short)
      .filter(id => SHORT_HEX_ID_RE.test(id) && id.startsWith(target))
    if (matches.length !== 1) {
      process.stderr.write(
        matches.length === 0
          ? `No job matching '${target}'\n`
          : `Ambiguous prefix '${target}', matches: ${matches.join(', ')}\n`,
      )
      await logRespawnBad(matches.length === 0 ? 'no_match' : 'ambiguous')
      process.exitCode = 1
      return
    }
  }

  const { ensureDaemonRunning } = await import('./installPrompt.js')
  const daemon = await ensureDaemonRunning({
    forceTransient: true,
    mayPromptInstall: false,
  })
  if (!daemon.ok) {
    const reason = daemon.reason ?? 'not running'
    process.stderr.write(
      `Couldn't respawn — ${backgroundServiceLabel()} is unavailable (${reason})${respawnStatusHint()}\n`,
    )
    await logRespawnBad('daemon_unavailable')
    process.exitCode = 1
    return
  }

  const { forceRespawnJob } = await import('./forceRespawnJob.js')
  if (target === '--all') {
    const { isExecJob, isTerminalState, listAllJobs, patchBgJobState } =
      await import('./jobState.js')
    const allJobs = await listAllJobs()
    const currentVersion =
      typeof MACRO !== 'undefined' && typeof MACRO.VERSION === 'string'
        ? MACRO.VERSION
        : ''
    const { liveToRespawn, finishedOldVersion, skippedExec } =
      selectJobsForRespawnAll(
        allJobs,
        currentVersion,
        isTerminalState,
        isExecJob,
      )
    for (const skipped of skippedExec) {
      await logEventAsync('tengu_bg_respawn_unconfirmed_bail', {
        reason:
          'exec_already_ran' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      process.stdout.write(
        `skipped ${skipped.short} (shell command already ran)\n`,
      )
    }
    const jobsToHandle = [...liveToRespawn, ...finishedOldVersion]
    if (jobsToHandle.length === 0) {
      process.stdout.write('no live jobs to respawn\n')
      return
    }
    let restarted = 0
    let stillAlive = 0
    for (const job of liveToRespawn) {
      const result = await forceRespawnJob(job.short)
      if (result.ok) {
        restarted++
        const arrow =
          result.short !== job.short ? ` \u2192 ${result.short}` : ''
        process.stdout.write(`respawned ${job.short}${arrow}\n`)
      } else if ('alive' in result && result.alive) {
        stillAlive++
        process.exitCode = 1
        process.stderr.write(
          `${job.short}: still running — couldn't confirm restart, retry in a moment\n`,
        )
      } else {
        process.exitCode = 1
        process.stderr.write(`${job.short}: ${result.error}\n`)
      }
    }
    // Official 2.1.345 (#150): update finished background sessions left on an
    // old binary version (respawn if worker pid still live, else re-tag version).
    for (const job of finishedOldVersion) {
      if (
        job.state.pid &&
        job.state.pid > 0 &&
        isProcessRunning(job.state.pid)
      ) {
        const result = await forceRespawnJob(job.short)
        if (result.ok) {
          restarted++
          const arrow =
            result.short !== job.short ? ` \u2192 ${result.short}` : ''
          process.stdout.write(`respawned ${job.short}${arrow}\n`)
        } else if ('alive' in result && result.alive) {
          stillAlive++
          process.exitCode = 1
          process.stderr.write(
            `${job.short}: still running — couldn't confirm restart, retry in a moment\n`,
          )
        } else {
          process.exitCode = 1
          process.stderr.write(`${job.short}: ${result.error}\n`)
        }
      } else if (currentVersion) {
        patchBgJobState(job.short, { cliVersion: currentVersion })
        restarted++
        process.stdout.write(`updated ${job.short} to ${currentVersion}\n`)
      }
    }
    if (restarted === jobsToHandle.length) await logRespawnOk()
    else if (restarted > 0 || stillAlive > 0) {
      await logRespawnBad(stillAlive > 0 ? 'still_alive' : 'partial')
    } else await logRespawnBad('spawn_failed')
    return
  }

  const { resolveJobShortByPrefix } = await import('./deleteJob.js')
  const resolved = await resolveJobShortByPrefix(target)
  if (!resolved.ok) {
    process.stderr.write(
      resolved.kind === 'none'
        ? `No job matching '${target}'\n`
        : `Ambiguous prefix '${target}', matches: ${resolved.matches.join(', ')}\n`,
    )
    await logRespawnBad(resolved.kind === 'none' ? 'no_match' : 'ambiguous')
    process.exitCode = 1
    return
  }

  const result = await forceRespawnJob(resolved.short)
  if (!result.ok && 'alive' in result && result.alive) {
    process.stderr.write(
      `${resolved.short}: still running — couldn't confirm restart, retry in a moment\n`,
    )
    await logRespawnBad('still_alive')
    process.exitCode = 1
    return
  }
  if (!result.ok) {
    process.stderr.write(`${result.error}\n`)
    await logRespawnBad('spawn_failed')
    process.exitCode = 1
    return
  }
  await logRespawnOk()
  const arrow = result.short !== resolved.short ? ` \u2192 ${result.short}` : ''
  process.stdout.write(`respawned ${resolved.short}${arrow}\n`)
}

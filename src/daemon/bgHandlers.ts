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
import { join } from 'path'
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
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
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
 * `claude daemon attach <target>` — attach to a background session.
 *
 * Engine-aware: tmux sessions use tmux attach, detached sessions use log tail.
 */
export async function attachHandler(target: string | undefined): Promise<void> {
  const sessions = await listLiveSessions()

  if (!target) {
    // Find bg sessions (tmux or detached)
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
      target = bgSessions[0]!.sessionId
    } else {
      console.log('Multiple background sessions. Specify one:')
      for (const s of bgSessions) {
        const label = s.name ? `${s.name} (${s.sessionId})` : s.sessionId
        const engineType = resolveSessionEngine(s)
        console.log(`  ${label}  PID=${s.pid}  engine=${engineType}`)
      }
      return
    }
  }

  const session = findSession(sessions, target)
  if (!session) {
    console.error(`Session not found: ${target}`)
    process.exitCode = 1
    return
  }

  const engineType = resolveSessionEngine(session)

  try {
    let attachResult: DetachAttachResult | undefined
    if (engineType === 'tmux') {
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
      shouldOpenAgentsViewOnDetach(
        attachResult,
        process.stdout.isTTY === true,
        process.stdin.isTTY === true,
      )
    ) {
      process.env.CLAUDE_AGENTS_SELECT = session.sessionId
      await openAgentsViewOnDetach()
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

/**
 * Official 2.1.335 (#27) — `claude stop <id>` handler with guaranteed
 * stdout/stderr status and `process.exitCode = 1` when kill cannot be
 * confirmed (e.g. background service just died or is restarting).
 */
export async function stopBgJobHandler(
  target: string | undefined,
  deps?: {
    resolvePrefix?: (
      prefix: string,
    ) => Promise<
      | { ok: true; short: string }
      | { ok: false; kind: 'none' | 'ambiguous'; matches?: string[] }
    >
    killJob?: (
      short: string,
      opts?: { state?: { state: string; tempo?: string } },
    ) => Promise<{ confirmed: boolean; error?: string }>
    readState?: (
      short: string,
    ) => { state: string; tempo?: string; worktreePath?: string } | null
    writeStdout?: (s: string) => void
    writeStderr?: (s: string) => void
  },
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
  const resolvePrefix =
    deps?.resolvePrefix ??
    (async p => {
      const { resolveJobShortByPrefix } = await import('./deleteJob.js')
      return resolveJobShortByPrefix(p)
    })
  const resolved = await resolvePrefix(target)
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
  const short = resolved.short
  const readState =
    deps?.readState ??
    (s => {
      const { readBgJobState } =
        require('./jobState.js') as typeof import('./jobState.js')
      return readBgJobState(s)
    })
  const state = readState(short)
  const killJob =
    deps?.killJob ??
    (async (s, o) => {
      const { killJobConfirmed } = await import('./xyrRespawn.js')
      return killJobConfirmed(s, o)
    })
  const { confirmed, error } = await killJob(short, {
    state: state ?? undefined,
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
  if (state?.worktreePath) {
    out(
      `  worktree kept at ${state.worktreePath}\n  run 'claude rm ${short}' to remove the worktree and session\n`,
    )
  }
}

/**
 * densable gJ_ — `claude rm <id>` / `claude daemon rm <id>`.
 * Delete a background job + worktree via C2e (deleteJob), not bare removeJob.
 */
export async function rmHandler(target: string | undefined): Promise<void> {
  if (target === '--help' || target === '-h') {
    process.stdout.write(
      `Usage: claude rm <id>\n\n  If it's safe, remove a background session from the list and delete its worktree. Its conversation is kept: \`claude --resume\` lists it. Unlike \`stop\`, works on already-exited sessions.\n`,
    )
    process.exitCode = 0
    return
  }
  if (target?.startsWith('-')) {
    process.stderr.write(`unknown option '${target}'\nUsage: claude rm <id>\n`)
    process.exitCode = 1
    return
  }
  if (!target) {
    process.stderr.write(`Usage: claude rm <id>\n`)
    process.exitCode = 1
    return
  }

  const { resolveJobShortByPrefix, deleteJob, formatKeptWorktreeReason } =
    await import('./deleteJob.js')
  const { readBgJobState } = await import('./jobState.js')

  const resolved = await resolveJobShortByPrefix(target)
  if (!resolved.ok) {
    if (resolved.kind === 'none') {
      process.stderr.write(`No job matching '${target}'\n`)
    } else {
      process.stderr.write(
        `Ambiguous prefix '${target}', matches: ${resolved.matches.join(', ')}\n`,
      )
    }
    process.exitCode = 1
    return
  }

  const short = resolved.short
  const state = readBgJobState(short)
  const result = await deleteJob(short)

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
      process.stdout.write(
        `kept ${short} \u2014 worktree ${formatKeptWorktreeReason(result.keptReason, result.keptErrorSummary)}\n  worktree kept at ${result.keptWorktree}\n  ${followUp}\n`,
      )
      process.exitCode = 1
      return
    }
    process.stderr.write(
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
  process.stdout.write(`${msg}\n`)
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

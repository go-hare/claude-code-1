import { spawn } from 'child_process'
import { structuredPatch } from 'diff'
import { constants as fsConstants, type FSWatcher, watch as fsWatch } from 'fs'
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rm,
  writeFile,
} from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, isAbsolute, join, relative, sep } from 'path'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { isEnvDefinedFalsy, isEnvTruthy } from 'src/utils/envUtils.js'
import { logForDebugging } from 'src/utils/debug.js'
import {
  type FileState,
  isFullEnoughFileRead,
} from 'src/utils/fileStateCache.js'
import { getPlatform } from 'src/utils/platform.js'
import { parseForSecurityFromAst } from 'src/utils/bash/ast.js'
import { getParserModule } from 'src/utils/bash/bashParser.js'
import { splitCommand_DEPRECATED } from 'src/utils/bash/commands.js'
import { tryParseShellCommand } from 'src/utils/bash/shellQuote.js'
import type { PermissionMode } from 'src/utils/permissions/PermissionMode.js'
import {
  getActiveSessionFromAls,
  getBootstrapSession,
  RootSessionSlot,
  runWithSession,
} from 'src/utils/sessionHost.js'
import {
  getInitialSettings,
  getSettingsForSource,
} from 'src/utils/settings/settings.js'

/** densable dce — max files with hunks in the tool result */
const MAX_DIFF_FILES = 5
/** densable F2 — max changedFiles paths for hooks */
const MAX_CHANGED_FILES = 200
/** densable mer / ger — hunk size gate */
const MAX_HUNK_LINES = 400
const MAX_HUNK_CHARS = 64_000

/** Official 2.1.333 #301 (`L$`, `Nde`, `drr`, `lrr`): timeout & give-up budgets. */
export const BASH_EDIT_DIFF_SHORT_TIMEOUT_MS =
  process.platform === 'win32' ? 2000 : 750
export const BASH_EDIT_DIFF_LONG_TIMEOUT_MS = 10_000
export const BASH_EDIT_DIFF_MAX_HARD_FAILURES = 2
export const BASH_EDIT_DIFF_MAX_SLOW_FAILURES = 8
/** Official 2.1.333 #275 (`Yrr`): delay before re-checking a removed-and-recreated dir on Linux. */
export const BASH_EDIT_DIFF_RECREATED_DIR_RECHECK_MS = 5
/** Official 2.1.334 (`E3t` in `chunk-gd6s5pqh.js @6129877`): max observed paths before falling back to git diff-tree. */
export const BASH_EDIT_DIFF_MAX_OBSERVED_PATHS = 1000
/** Total byte budget across observed file reads in a single watch-driven diff (gold `C3t`). */
const BASH_EDIT_DIFF_TOTAL_OBSERVED_BYTES = 2 * 1024 * 1024

const GIT_STATE_SWITCH_SUBCOMMANDS = [
  'checkout',
  'switch',
  'stash',
  'pull',
  'merge',
  'rebase',
  'reset',
  'restore',
  'clean',
  'cherry-pick',
  'revert',
]

const GIT_STATE_SWITCH = new RegExp(
  String.raw`^[ \t]*(?:sudo[ \t]+)?git[ \t]+(?:${GIT_STATE_SWITCH_SUBCOMMANDS.join('|')})(?:[ \t]+[A-Za-z0-9._/@~^][A-Za-z0-9._/@~^-]*){0,16}\s*$`,
)

export type BashEditDiffHunk = {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

export type BashEditDiffFile = {
  filePath: string
  hunks: BashEditDiffHunk[]
  created?: boolean
  deleted?: boolean
}

export type BashEditDiff = {
  files: BashEditDiffFile[]
  moreFiles: number
  changedFiles?: string[]
  skipped?: boolean
  unavailable?: boolean
  shared?: boolean
}

export type BashEditDiffSnapshot = {
  repoRoot: string
  gitDirectory: string
  tree: string
  commandStartedAt?: number
  linuxWatcher?: LinuxDirWatchState
  observedPaths?: Set<string>
}

/**
 * densable lMt env half — CLAUDE_CODE_THRIFTY_SONIC. Skip GrowthBook cohort.
 */
function isThriftySonic(): boolean {
  const raw = process.env.CLAUDE_CODE_THRIFTY_SONIC
  if (raw !== undefined) return isEnvTruthy(raw)
  return false
}

function trustedBashEditDiffSetting(): boolean | undefined {
  // densable _k — policy / flag / user only (not project/local)
  for (const source of [
    'policySettings',
    'flagSettings',
    'userSettings',
  ] as const) {
    const value = getSettingsForSource(source)?.bashEditDiffEnabled
    if (value !== undefined) return value
  }
  return undefined
}

/**
 * densable y5t body — env, then trusted settings, then auto/bypass && thrifty.
 */
export function resolveBashEditDiffEnabled(
  mode: PermissionMode,
  env: string | undefined,
  trusted: boolean | undefined,
  merged: boolean | undefined,
  thrifty: boolean,
): boolean {
  if (env !== undefined) {
    if (isEnvTruthy(env)) return true
    if (isEnvDefinedFalsy(env)) return false
  }
  if (trusted === false || merged === false) return false
  if (trusted === true) return true
  return (mode === 'auto' || mode === 'bypassPermissions') && thrifty
}

export function isBashEditDiffEnabled(mode: PermissionMode): boolean {
  return resolveBashEditDiffEnabled(
    mode,
    process.env.CLAUDE_CODE_BASH_EDIT_DIFF,
    trustedBashEditDiffSetting(),
    getInitialSettings().bashEditDiffEnabled,
    isThriftySonic(),
  )
}

/** densable _5t — skip snapshot around git checkout/switch/stash/… */
export function isGitStateSwitchCommand(command: string): boolean {
  return GIT_STATE_SWITCH.test(command)
}

/** SEA `SIt` (@294057169) — extract git subcommand skipping leading flags. */
function getGitSubcommand(argv: string[]): string | undefined {
  if (argv[0] !== 'git') return undefined
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg) continue
    if (arg.startsWith('-')) {
      if (arg === '-C' || arg === '-c') i++
      continue
    }
    return arg
  }
  return undefined
}

/**
 * SEA `Fxs` (@294112531) — true when any subcommand in a compound command
 * runs a git state-switching subcommand (`treeMoved` in BashToolResultMessage).
 */
export function commandHasGitStateSwitch(command: string): boolean {
  try {
    const tree =
      command.length <= 10_000 ? getParserModule()?.parse(command) : null
    const ast = tree ? parseForSecurityFromAst(command, tree) : undefined
    const argvs: string[][] =
      ast?.kind === 'simple'
        ? ast.commands.map(c => c.argv)
        : splitCommand_DEPRECATED(command).map(sub => {
            const parsed = tryParseShellCommand(sub)
            return parsed.success
              ? parsed.tokens.filter((t): t is string => typeof t === 'string')
              : []
          })
    return argvs.some(argv =>
      GIT_STATE_SWITCH_SUBCOMMANDS.includes(
        getGitSubcommand(argv[0] === 'sudo' ? argv.slice(1) : argv) ?? '',
      ),
    )
  } catch (err) {
    logForDebugging(`bashEditDiff: command parse failed: ${String(err)}`)
    return false
  }
}

type RepoBudgetState = {
  hardFailures: Map<string, number>
  slowFailures: Map<string, number>
  quickRepos: Set<string>
}

const repoBudgetSlot = new RootSessionSlot<RepoBudgetState>(() => ({
  hardFailures: new Map(),
  slowFailures: new Map(),
  quickRepos: new Set(),
}))

function getRepoBudgetState(): RepoBudgetState {
  return repoBudgetSlot.of(getBootstrapSession())
}

function isSnugCatmullEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_snug_catmull', true)
}

/** Official 2.1.333 #301 (`N$`): true once hard failures >= 2 or slow failures >= 8 without quick success. */
export function hasBashEditDiffGivenUpOnRepo(repoRoot: string): boolean {
  const state = getRepoBudgetState()
  if (
    (state.hardFailures.get(repoRoot) ?? 0) >= BASH_EDIT_DIFF_MAX_HARD_FAILURES
  ) {
    return true
  }
  return (
    isSnugCatmullEnabled() &&
    (state.slowFailures.get(repoRoot) ?? 0) >= BASH_EDIT_DIFF_MAX_SLOW_FAILURES
  )
}

/** Official 2.1.333 #301 (`Ett`): a quick success clears consecutive slow-failure count (unless already given up). */
export function recordBashEditDiffQuickSuccess(repoRoot: string): void {
  const state = getRepoBudgetState()
  state.quickRepos.add(repoRoot)
  if (!hasBashEditDiffGivenUpOnRepo(repoRoot)) {
    state.slowFailures.delete(repoRoot)
  }
}

/** Official 2.1.333 #301 (`Arr` / `Prr`): record a short-timeout failure; returns true if caller may keep private dir and retry with longer timeout. */
export function recordBashEditDiffSlowFailure(repoRoot: string): boolean {
  const state = getRepoBudgetState()
  const wasGivenUp = hasBashEditDiffGivenUpOnRepo(repoRoot)
  const next = (state.slowFailures.get(repoRoot) ?? 0) + 1
  if (!isSnugCatmullEnabled() || next >= BASH_EDIT_DIFF_MAX_SLOW_FAILURES) {
    state.slowFailures.set(repoRoot, next)
    if (!wasGivenUp && hasBashEditDiffGivenUpOnRepo(repoRoot)) {
      logForDebugging(`bashEditDiff: giving up on ${repoRoot} for this session`)
    }
    return false
  }
  state.slowFailures.set(repoRoot, next)
  state.quickRepos.delete(repoRoot)
  return true
}

/** Official 2.1.333 #301 (`Q5t`): record a hard snapshot/status failure (increments both hard and slow counters). */
export function recordBashEditDiffHardFailure(repoRoot: string): void {
  const state = getRepoBudgetState()
  const wasGivenUp = hasBashEditDiffGivenUpOnRepo(repoRoot)
  state.hardFailures.set(repoRoot, (state.hardFailures.get(repoRoot) ?? 0) + 1)
  state.slowFailures.set(repoRoot, (state.slowFailures.get(repoRoot) ?? 0) + 1)
  state.quickRepos.delete(repoRoot)
  if (!wasGivenUp && hasBashEditDiffGivenUpOnRepo(repoRoot)) {
    logForDebugging(`bashEditDiff: giving up on ${repoRoot} for this session`)
  }
}

export function _resetBashEditDiffRepoBudgetForTesting(): void {
  const state = getRepoBudgetState()
  state.hardFailures.clear()
  state.slowFailures.clear()
  state.quickRepos.clear()
}

/**
 * Official 2.1.332 #71 (`H3t`): race a bashEditDiff promise against the
 * command's AbortSignal (Esc) so waiting on a slow git diff never blocks
 * cancellation or holds the next message.
 */
export async function awaitBashEditDiffWithAbort<T>(
  promise: Promise<T>,
  fallback: T,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    void promise.catch(() => {})
    return fallback
  }
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>(resolve => {
        onAbort = () => resolve(fallback)
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

function runGit(
  args: string[],
  opts: {
    cwd: string
    env?: NodeJS.ProcessEnv
    timeout?: number
    input?: string
    signal?: AbortSignal
  },
): Promise<{ stdout: string; code: number; timedOut: boolean }> {
  return new Promise(resolve => {
    if (opts.signal?.aborted) {
      resolve({ stdout: '', code: 1, timedOut: false })
      return
    }
    const child = spawn('git', args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env, GIT_OPTIONAL_LOCKS: '1' },
      stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(opts.input)
    }
    let stdout = ''
    let timedOut = false
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    const onAbort = () => {
      child.kill('SIGKILL')
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, opts.timeout ?? BASH_EDIT_DIFF_LONG_TIMEOUT_MS)
    const finish = (code: number) => {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      resolve({ stdout, code, timedOut })
    }
    child.on('close', code => {
      finish(code ?? 1)
    })
    child.on('error', () => {
      finish(1)
    })
  })
}

async function resolveRepoRoot(
  cwd: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const { stdout, code } = await runGit(['rev-parse', '--show-toplevel'], {
    cwd,
    timeout: 2000,
    signal,
  })
  if (code !== 0) return null
  const root = stdout.trim()
  return root || null
}

function hunksFit(hunks: BashEditDiffHunk[]): boolean {
  let lines = 0
  let chars = 0
  for (const hunk of hunks) {
    lines += hunk.lines.length
    for (const line of hunk.lines) chars += line.length
  }
  return lines <= MAX_HUNK_LINES && chars <= MAX_HUNK_CHARS
}

function parseDiffTreeHunks(stdout: string): Map<string, BashEditDiffHunk[]> {
  const hunks = new Map<string, BashEditDiffHunk[]>()
  const parts = stdout.split(/^diff --git /m).filter(Boolean)
  for (const part of parts) {
    const nl = part.indexOf('\n')
    const header = nl === -1 ? part : part.slice(0, nl)
    const same = header.match(/^a\/(.+) b\/\1$/)
    const path = same
      ? same[1]
      : header
          .match(/ b\/(.+)$/)?.[1]
          ?.replace(/^"/, '')
          .replace(/"$/, '')
    if (!path) continue
    const fileHunks: BashEditDiffHunk[] = []
    let current: BashEditDiffHunk | null = null
    for (const line of part.split('\n').slice(1)) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
      if (m) {
        if (current) fileHunks.push(current)
        current = {
          oldStart: Number.parseInt(m[1] ?? '0', 10),
          oldLines: Number.parseInt(m[2] ?? '1', 10),
          newStart: Number.parseInt(m[3] ?? '0', 10),
          newLines: Number.parseInt(m[4] ?? '1', 10),
          lines: [],
        }
        continue
      }
      if (
        current &&
        (line.startsWith('+') || line.startsWith('-') || line.startsWith(' '))
      ) {
        current.lines.push(line)
      }
    }
    if (current) fileHunks.push(current)
    if (fileHunks.length > 0) {
      const existing = hunks.get(path)
      hunks.set(path, existing ? [...existing, ...fileHunks] : fileHunks)
    }
  }
  return hunks
}

function unescapeGitPath(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"')) {
    return raw
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
  }
  return raw
}

/**
 * Official 2.1.319 #1742 (`Tmi` + `_mi`):
 * Parse `git status --porcelain=v2 -z` output to collect changed, deleted, and
 * untracked-directory paths, then explicitly re-index via
 * `git update-index --add --remove -z --stdin` / `--force-remove -z --stdin`.
 * This prevents git's racy-clean optimization from missing files written in
 * the same second as the prior index update.
 */
export function parsePorcelainV2Status(stdout: string): {
  changed: string[]
  deleted: string[]
  untrackedDirectories: string[]
} {
  const changed: string[] = []
  const deleted: string[] = []
  const untrackedDirectories: string[] = []
  for (const entry of stdout.split('\0')) {
    if (!entry) continue
    if (entry.startsWith('? ')) {
      const p = entry.slice(2)
      if (!p) continue
      if (p.endsWith('/')) {
        untrackedDirectories.push(p)
      } else {
        changed.push(p)
      }
    } else if (entry.startsWith('1 ')) {
      // 1 XY sub mH mI mW hH hI path
      const xy = entry.slice(2, 4)
      const parts = entry.split(' ')
      const p = parts.slice(8).join(' ')
      if (!p) continue
      if (xy[1] === 'D') {
        deleted.push(p)
      } else {
        changed.push(p)
      }
    } else if (entry.startsWith('u ')) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const xy = entry.slice(2, 4)
      const parts = entry.split(' ')
      const p = parts.slice(10).join(' ')
      if (!p) continue
      if (xy[1] === 'D') {
        deleted.push(p)
      } else {
        changed.push(p)
      }
    }
  }
  return { changed, deleted, untrackedDirectories }
}

async function syncPrivateIndexAndWriteTree(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string | null> {
  const budget = getRepoBudgetState()
  const statusTimeout = budget.quickRepos.has(repoRoot)
    ? BASH_EDIT_DIFF_SHORT_TIMEOUT_MS
    : BASH_EDIT_DIFF_LONG_TIMEOUT_MS
  const statusRes = await runGit(
    [
      'status',
      '--porcelain=v2',
      '-z',
      '--untracked-files=normal',
      '--ignored=no',
      '--no-renames',
      '--ignore-submodules=all',
    ],
    { cwd: repoRoot, env, timeout: statusTimeout, signal },
  )
  if (statusRes.code !== 0) {
    if (!signal?.aborted) {
      if (
        statusRes.timedOut &&
        statusTimeout === BASH_EDIT_DIFF_SHORT_TIMEOUT_MS &&
        recordBashEditDiffSlowFailure(repoRoot)
      ) {
        logForDebugging(
          `bashEditDiff: status ran past ${statusTimeout} ms; keeping the private directory, and the next read gets longer`,
        )
      } else {
        recordBashEditDiffHardFailure(repoRoot)
      }
    }
    return null
  }
  const { changed, deleted, untrackedDirectories } = parsePorcelainV2Status(
    statusRes.stdout,
  )
  // Official 2.1.333 #275 (`x3i`): if a previously indexed path was removed and
  // replaced by a directory on disk, include it in untrackedDirectories so
  // `ls-files --others` picks up the new files inside it.
  const dirsToScan = [...untrackedDirectories]
  for (const rel of deleted) {
    const st = await lstat(join(repoRoot, rel)).catch(() => null)
    if (st?.isDirectory()) {
      dirsToScan.push(`${rel}/`)
    }
  }
  if (dirsToScan.length > 0) {
    const lsRes = await runGit(
      ['ls-files', '-z', '--others', '--exclude-standard', '--', ...dirsToScan],
      { cwd: repoRoot, env, timeout: statusTimeout, signal },
    )
    if (lsRes.code !== 0) {
      if (!signal?.aborted) recordBashEditDiffHardFailure(repoRoot)
      return null
    }
    for (const f of lsRes.stdout.split('\0')) {
      if (f && !f.endsWith('/')) {
        changed.push(f)
      }
    }
  }
  if (deleted.length > 0) {
    const rmRes = await runGit(
      ['update-index', '--force-remove', '-z', '--stdin'],
      {
        cwd: repoRoot,
        env,
        timeout: statusTimeout,
        input: `${deleted.join('\0')}\0`,
        signal,
      },
    )
    if (rmRes.code !== 0) {
      if (!signal?.aborted) recordBashEditDiffHardFailure(repoRoot)
      return null
    }
  }
  if (changed.length > 0) {
    const addRes = await runGit(
      ['update-index', '--add', '--remove', '-z', '--stdin'],
      {
        cwd: repoRoot,
        env,
        timeout: statusTimeout,
        input: `${changed.join('\0')}\0`,
        signal,
      },
    )
    if (addRes.code !== 0) {
      if (!signal?.aborted) recordBashEditDiffHardFailure(repoRoot)
      return null
    }
  }
  const tree = await runGit(['write-tree'], {
    cwd: repoRoot,
    env,
    timeout: statusTimeout,
    signal,
  })
  const sha = tree.stdout.trim()
  if (tree.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
    if (!signal?.aborted) recordBashEditDiffHardFailure(repoRoot)
    return null
  }
  recordBashEditDiffQuickSuccess(repoRoot)
  return sha
}

/**
 * densable j2 — snapshot worktree as a tree via a private GIT_DIR + alternates.
 */
export async function takeBashEditDiffSnapshot(
  cwd: string,
  signal?: AbortSignal,
): Promise<BashEditDiffSnapshot | 'unavailable' | null> {
  let privateDir: string | undefined
  let linuxWatcher: LinuxDirWatchState | undefined
  try {
    if (signal?.aborted) return null
    const repoRoot = await resolveRepoRoot(cwd, signal)
    if (!repoRoot) return null
    if (hasBashEditDiffGivenUpOnRepo(repoRoot)) return null
    const gitDirResult = await runGit(['rev-parse', '--absolute-git-dir'], {
      cwd: repoRoot,
      timeout: 2000,
      signal,
    })
    if (gitDirResult.code !== 0) {
      if (!signal?.aborted) recordBashEditDiffHardFailure(repoRoot)
      return 'unavailable'
    }
    const realGitDir = gitDirResult.stdout.trim()
    privateDir = await mkdtemp(join(tmpdir(), 'cc-bash-edit-diff-'))
    await mkdir(join(privateDir, 'objects', 'info'), { recursive: true })
    await mkdir(join(privateDir, 'refs', 'heads'), { recursive: true })
    await mkdir(join(privateDir, 'info'), { recursive: true })
    await writeFile(join(privateDir, 'HEAD'), 'ref: refs/heads/main\n', {
      flag: 'wx',
    })
    await writeFile(
      join(privateDir, 'config'),
      '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tautocrlf = false\n',
      { flag: 'wx' },
    )
    await writeFile(
      join(privateDir, 'objects', 'info', 'alternates'),
      `${join(realGitDir, 'objects')}\n`,
      { flag: 'wx' },
    )
    try {
      await copyFile(join(realGitDir, 'index'), join(privateDir, 'index'))
    } catch {
      // empty index is fine
    }
    const env = { GIT_DIR: privateDir, GIT_WORK_TREE: repoRoot }
    const treeSha = await syncPrivateIndexAndWriteTree(repoRoot, env, signal)
    if (!treeSha) {
      await rm(privateDir, { recursive: true, force: true }).catch(() => {})
      privateDir = undefined
      return 'unavailable'
    }
    const commandStartedAt = Date.now()
    let observedPaths: Set<string> | undefined
    if (getPlatform() === 'linux') {
      const realRoot = await realpath(repoRoot).catch(() => repoRoot)
      observedPaths = new Set<string>()
      const tracked = observedPaths
      linuxWatcher = createSimpleLinuxDirWatcher(
        repoRoot,
        realRoot,
        changedPath => {
          if (tracked.size >= BASH_EDIT_DIFF_MAX_OBSERVED_PATHS) {
            if (linuxWatcher) linuxWatcher.overflow = true
            return
          }
          tracked.add(changedPath)
        },
      )
      const ignoredDirs = await collectIgnoredLinuxWatchDirs(
        repoRoot,
        env,
        signal,
      )
      for (const dir of ignoredDirs) {
        linuxWatcher.ignored.add(dir)
      }
      await attachLinuxDirWatchTree(linuxWatcher, repoRoot)
      if (linuxWatcher.failed) {
        closeAllLinuxWatchers(linuxWatcher)
      }
    }
    return {
      repoRoot,
      gitDirectory: privateDir,
      tree: treeSha,
      commandStartedAt,
      ...(linuxWatcher ? { linuxWatcher, observedPaths } : {}),
    }
  } catch (e) {
    if (linuxWatcher) {
      linuxWatcher.failed = true
      closeAllLinuxWatchers(linuxWatcher)
    }
    if (privateDir) {
      await rm(privateDir, { recursive: true, force: true }).catch(() => {})
    }
    logForDebugging(`bashEditDiff: snapshot failed: ${String(e)}`)
    return 'unavailable'
  }
}

const EMPTY_BLOB_SHAS = new Set([
  'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
  '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813',
])

const PREWARM_SNAPSHOT_TTL_MS = 15_000
type PrewarmedSnapshotEntry = {
  promise: Promise<BashEditDiffSnapshot | 'unavailable' | null>
  startedAt: number
  timer: ReturnType<typeof setTimeout>
}
const prewarmedSnapshotsSlot = new RootSessionSlot<
  Map<string, PrewarmedSnapshotEntry>
>(() => new Map())

function getPrewarmedSnapshots(): Map<string, PrewarmedSnapshotEntry> {
  return prewarmedSnapshotsSlot.of(getBootstrapSession())
}

/**
 * Dispose a Bash edit diff snapshot: mark any Linux inotify watcher failed so
 * in-flight async re-attachments cannot reopen FDs, close all active watchers,
 * and remove the temporary private git directory.
 */
export async function disposeBashEditDiffSnapshot(
  snap: BashEditDiffSnapshot | 'unavailable' | null | undefined,
): Promise<void> {
  if (!snap || snap === 'unavailable') return
  if (snap.linuxWatcher) {
    snap.linuxWatcher.failed = true
    closeWatchersUnder(snap.linuxWatcher.watchers, snap.linuxWatcher.root)
  }
  await rm(snap.gitDirectory, { recursive: true, force: true }).catch(() => {})
}

function cleanupPrewarmedSnapshotPromise(
  promise: Promise<BashEditDiffSnapshot | 'unavailable' | null>,
): void {
  void promise.then(snap => {
    void disposeBashEditDiffSnapshot(snap)
  })
}

function prewarmSnapshotKey(cwd: string, toolUseId?: string): string {
  return toolUseId ? `${toolUseId}\0${cwd}` : cwd
}

function sweepExpiredPrewarmedSnapshots(
  snapshots: Map<string, PrewarmedSnapshotEntry>,
  nowMs: number,
): void {
  for (const [key, entry] of snapshots) {
    if (nowMs - entry.startedAt >= PREWARM_SNAPSHOT_TTL_MS) {
      snapshots.delete(key)
      clearTimeout(entry.timer)
      cleanupPrewarmedSnapshotPromise(entry.promise)
    }
  }
}

/**
 * Official 2.1.327 #488: pre-warm the Bash edit diff snapshot early in auto
 * and bypass permissions modes so the diff is ready sooner when the command
 * finishes. Keyed by `toolUseId` (when provided) with TTL cleanup so denied
 * or abandoned commands never leak temp dirs or poison later commands.
 */
export function prewarmBashEditDiffSnapshot(
  cwd: string,
  toolUseId?: string,
  now: () => number = Date.now,
): Promise<BashEditDiffSnapshot | 'unavailable' | null> {
  const snapshots = getPrewarmedSnapshots()
  const nowMs = now()
  sweepExpiredPrewarmedSnapshots(snapshots, nowMs)
  const key = prewarmSnapshotKey(cwd, toolUseId)
  const existing = snapshots.get(key)
  if (existing) {
    if (nowMs - existing.startedAt < PREWARM_SNAPSHOT_TTL_MS) {
      return existing.promise
    }
    snapshots.delete(key)
    clearTimeout(existing.timer)
    cleanupPrewarmedSnapshotPromise(existing.promise)
  }
  const promise = takeBashEditDiffSnapshot(cwd)
  const capturedSession = getActiveSessionFromAls()
  const timer = setTimeout(() => {
    const expire = () => {
      const current = snapshots.get(key)
      if (current?.promise === promise) {
        snapshots.delete(key)
        cleanupPrewarmedSnapshotPromise(promise)
      }
    }
    if (
      capturedSession !== undefined &&
      getActiveSessionFromAls() !== capturedSession
    ) {
      runWithSession(capturedSession, expire)
      return
    }
    expire()
  }, PREWARM_SNAPSHOT_TTL_MS)
  timer.unref()
  snapshots.set(key, { promise, startedAt: nowMs, timer })
  return promise
}

export function consumePrewarmedBashEditDiffSnapshot(
  cwd: string,
  toolUseId?: string,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<BashEditDiffSnapshot | 'unavailable' | null> {
  const snapshots = getPrewarmedSnapshots()
  const nowMs = now()
  const key = prewarmSnapshotKey(cwd, toolUseId)
  const existing = snapshots.get(key)
  if (existing) {
    snapshots.delete(key)
    clearTimeout(existing.timer)
    if (nowMs - existing.startedAt < PREWARM_SNAPSHOT_TTL_MS) {
      return existing.promise
    }
    cleanupPrewarmedSnapshotPromise(existing.promise)
  }
  return takeBashEditDiffSnapshot(cwd, signal)
}

export function discardPrewarmedBashEditDiffSnapshot(
  cwd: string,
  toolUseId?: string,
): void {
  const snapshots = getPrewarmedSnapshots()
  const key = prewarmSnapshotKey(cwd, toolUseId)
  const existing = snapshots.get(key)
  if (!existing) return
  snapshots.delete(key)
  clearTimeout(existing.timer)
  cleanupPrewarmedSnapshotPromise(existing.promise)
}

export function _resetPrewarmedBashEditDiffSnapshotsForTesting(): void {
  const snapshots = getPrewarmedSnapshots()
  for (const entry of snapshots.values()) {
    clearTimeout(entry.timer)
    cleanupPrewarmedSnapshotPromise(entry.promise)
  }
  snapshots.clear()
}

export type ReadFileStateLike = {
  get(key: string): RecordedReadFileEntry | FileState | undefined
}

function runGitBuffer(
  args: string[],
  opts: {
    cwd: string
    env?: NodeJS.ProcessEnv
    timeout?: number
    input?: string
    signal?: AbortSignal
  },
): Promise<{ stdout: Buffer; code: number; timedOut: boolean }> {
  return new Promise(resolve => {
    if (opts.signal?.aborted) {
      resolve({ stdout: Buffer.alloc(0), code: 1, timedOut: false })
      return
    }
    const child = spawn('git', args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env, GIT_OPTIONAL_LOCKS: '1' },
      stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    })
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(opts.input)
    }
    const chunks: Buffer[] = []
    let totalBytes = 0
    let timedOut = false
    child.stdout?.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length
      if (totalBytes > BASH_EDIT_DIFF_TOTAL_OBSERVED_BYTES * 4) {
        child.kill('SIGKILL')
        return
      }
      chunks.push(chunk)
    })
    const onAbort = () => {
      child.kill('SIGKILL')
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, opts.timeout ?? BASH_EDIT_DIFF_LONG_TIMEOUT_MS)
    const finish = (code: number) => {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      resolve({ stdout: Buffer.concat(chunks), code, timedOut })
    }
    child.on('close', code => {
      finish(code ?? 1)
    })
    child.on('error', () => {
      finish(1)
    })
  })
}

/**
 * Official 2.1.334 `E9i` (`cat-file --batch`): fetch pre-command blobs from
 * the snapshot tree for paths that were not served from `readFileState`
 * (including ALL symlinks, since symlinks must compare link targets).
 */
async function catFileBatchFromPrivateGit(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  tree: string,
  relPaths: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, Buffer | null> | null> {
  const out = new Map<string, Buffer | null>()
  if (relPaths.length === 0) return out
  const input = `${relPaths.map(p => `${tree}:${p}`).join('\n')}\n`
  const { stdout, code } = await runGitBuffer(['cat-file', '--batch'], {
    cwd: repoRoot,
    env,
    input,
    timeout: BASH_EDIT_DIFF_LONG_TIMEOUT_MS,
    signal,
  })
  if (code !== 0) return null
  let offset = 0
  for (const relPath of relPaths) {
    const nl = stdout.indexOf(10, offset)
    if (nl === -1) return null
    const header = stdout.subarray(offset, nl).toString('utf8')
    offset = nl + 1
    if (header.endsWith(' missing')) {
      out.set(relPath, null)
      continue
    }
    const parts = header.split(' ')
    const size = Number(parts.at(-1))
    const kind = parts.at(-2)
    if (
      !Number.isInteger(size) ||
      size < 0 ||
      offset + size + 1 > stdout.length
    ) {
      return null
    }
    out.set(
      relPath,
      kind === 'blob'
        ? Buffer.from(stdout.subarray(offset, offset + size))
        : null,
    )
    offset += size + 1
  }
  return out
}

async function checkIgnoredNewPaths(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  relPaths: readonly string[],
  signal?: AbortSignal,
): Promise<Set<string> | null> {
  const safePaths = relPaths.filter(p => !p.startsWith(':'))
  if (safePaths.length === 0) return new Set()
  const { stdout, code } = await runGit(
    ['check-ignore', '-z', '--stdin', '--no-index'],
    {
      cwd: repoRoot,
      env,
      input: `${safePaths.join('\0')}\0`,
      timeout: BASH_EDIT_DIFF_LONG_TIMEOUT_MS,
      signal,
    },
  )
  if (code !== 0 && code !== 1) return null
  return new Set(stdout.split('\0').filter(Boolean))
}

function isBinaryBuffer(buf: Buffer | null): boolean {
  return buf !== null && buf.includes(0)
}

function buildDiffHunksFromStrings(
  relPath: string,
  beforeStr: string,
  afterStr: string,
): BashEditDiffHunk[] {
  const patch = structuredPatch(relPath, relPath, beforeStr, afterStr, '', '', {
    context: 3,
  })
  return patch.hunks.map(h => ({
    oldStart: h.oldStart,
    oldLines: h.oldLines,
    newStart: h.newStart,
    newLines: h.newLines,
    lines: h.lines.filter(line => line !== ''),
  }))
}

const BASH_EDIT_DIFF_WATCH_SETTLE_TIMEOUT_MS = 500

async function filterChangedLargePaths(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  tree: string,
  candidates: readonly string[],
  signal?: AbortSignal,
): Promise<string[] | null> {
  if (candidates.length === 0) return []
  const lsTree = await runGit(
    ['ls-tree', '-r', '-z', tree, '--', ...candidates],
    { cwd: repoRoot, env, timeout: BASH_EDIT_DIFF_SHORT_TIMEOUT_MS, signal },
  )
  if (lsTree.code !== 0) return null
  const baselineOids = new Map<string, string>()
  for (const record of lsTree.stdout.split('\0')) {
    if (!record) continue
    const tabIdx = record.indexOf('\t')
    if (tabIdx === -1) continue
    const meta = record.slice(0, tabIdx).split(' ')
    const oid = meta[2]
    const rel = record.slice(tabIdx + 1)
    if (oid && rel) {
      baselineOids.set(rel, oid)
    }
  }
  const changed: string[] = []
  const trackedCandidates: string[] = []
  for (const rel of candidates) {
    if (!baselineOids.has(rel)) {
      changed.push(rel)
    } else {
      trackedCandidates.push(rel)
    }
  }
  if (trackedCandidates.length === 0) {
    return changed
  }
  const hashed = await runGit(['hash-object', '--stdin-paths'], {
    cwd: repoRoot,
    env,
    timeout: BASH_EDIT_DIFF_LONG_TIMEOUT_MS,
    input: `${trackedCandidates.map(rel => join(repoRoot, rel)).join('\n')}\n`,
    signal,
  })
  if (hashed.code !== 0) return null
  const currentOids = hashed.stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0)
  for (let i = 0; i < trackedCandidates.length; i++) {
    const rel = trackedCandidates[i]!
    const currentOid = currentOids[i]
    if (!currentOid || currentOid !== baselineOids.get(rel)) {
      changed.push(rel)
    }
  }
  return changed
}

/**
 * Official 2.1.334 `Isr` + `E9i`: compute diffs directly from watch-observed
 * paths + `resolveRecordedBeforeContent(...)`, falling back to git `cat-file`
 * only for `needsGitLookup` paths (including symlinks) and returning `null`
 * to trigger a full git `diff-tree` fallback on overflow / watcher failure /
 * directory-delete ambiguity.
 */
async function tryComputeDirectObservedDiff(
  snapshot: BashEditDiffSnapshot,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  readFileState?: ReadFileStateLike,
): Promise<BashEditDiff | null> {
  const { repoRoot, tree, commandStartedAt, linuxWatcher, observedPaths } =
    snapshot
  if (observedPaths === undefined) return null
  if (linuxWatcher?.pending && linuxWatcher.pending.size > 0) {
    const settled = await awaitPendingLinuxDirWatches(
      linuxWatcher,
      BASH_EDIT_DIFF_WATCH_SETTLE_TIMEOUT_MS,
    )
    if (!settled) {
      return null
    }
  }
  if (
    linuxWatcher?.failed ||
    linuxWatcher?.overflow ||
    observedPaths.size > BASH_EDIT_DIFF_MAX_OBSERVED_PATHS
  ) {
    return null
  }
  const realRepoRoot = await realpath(repoRoot).catch(() => repoRoot)
  const relSet = new Set<string>()
  for (const rawPath of observedPaths) {
    if (rawPath.endsWith(sep) || rawPath.endsWith('/')) {
      // Directory removal/recreation marker: fall back to git diff-tree so we
      // do not miss deleted files beneath the directory.
      return null
    }
    let rel: string
    if (isAbsolute(rawPath)) {
      const fromRepo = relative(repoRoot, rawPath).split(sep).join('/')
      if (
        fromRepo &&
        fromRepo !== '.' &&
        !fromRepo.startsWith('../') &&
        fromRepo !== '..'
      ) {
        rel = fromRepo
      } else {
        const fromReal = relative(realRepoRoot, rawPath).split(sep).join('/')
        if (
          fromReal &&
          fromReal !== '.' &&
          !fromReal.startsWith('../') &&
          fromReal !== '..'
        ) {
          rel = fromReal
        } else {
          // Handle symlinked ancestor paths (e.g. macOS `/var/folders` -> `/private/var/folders`).
          const realParent = await realpath(dirname(rawPath)).catch(() => null)
          if (realParent === null) continue
          const base = rawPath
            .slice(dirname(rawPath).length)
            .replace(/^[\\/]+/, '')
          rel = relative(realRepoRoot, join(realParent, base))
            .split(sep)
            .join('/')
        }
      }
    } else {
      rel = rawPath.split(sep).join('/')
    }
    if (
      !rel ||
      rel === '.' ||
      rel === '..' ||
      rel.startsWith('../') ||
      rel === '.git' ||
      rel.startsWith('.git/')
    ) {
      continue
    }
    relSet.add(rel)
    if (relSet.size > BASH_EDIT_DIFF_MAX_OBSERVED_PATHS) {
      return null
    }
  }
  if (relSet.size === 0) {
    return { files: [], moreFiles: 0 }
  }

  const after = new Map<string, Buffer | null>()
  const symlinkPaths = new Set<string>()
  const omittedTooLarge: string[] = []
  let totalReadBytes = 0

  for (const rel of relSet) {
    const fullPath = join(repoRoot, rel)
    const budget = Math.min(
      MAX_HUNK_CHARS,
      Math.max(0, BASH_EDIT_DIFF_TOTAL_OBSERVED_BYTES - totalReadBytes),
    )
    const obs = await readObservedFileOrLink(fullPath, budget)
    if (obs === 'missing') {
      after.set(rel, null)
    } else if (obs === 'too-large' || obs === 'unreadable') {
      omittedTooLarge.push(rel)
    } else if (obs === 'not-a-file') {
      // A newly created or recreated directory observed by inotify may have
      // files written inside it before its watcher attached; fall back to
      // `git diff-tree` when we cannot prove it was already watched.
      const isDir = await lstat(fullPath).then(
        st => st.isDirectory(),
        () => false,
      )
      if (isDir && (!linuxWatcher || !linuxWatcher.watchers.has(fullPath))) {
        if (linuxWatcher) {
          linuxWatcher.failed = true
          closeAllLinuxWatchers(linuxWatcher)
        }
        return null
      }
    } else if (Buffer.isBuffer(obs)) {
      totalReadBytes += obs.length
      after.set(rel, obs)
    } else {
      symlinkPaths.add(rel)
      after.set(rel, obs.link)
    }
  }

  const { before, fromHost, needsGitLookup } = resolveRecordedBeforeContent({
    repoRoot,
    paths: after.keys(),
    symlinkPaths,
    readFileState,
    commandStartedAt: commandStartedAt ?? Date.now(),
  })

  if (needsGitLookup.length > 0) {
    const fetched = await catFileBatchFromPrivateGit(
      repoRoot,
      env,
      tree,
      needsGitLookup,
      signal,
    )
    if (fetched === null) return null
    for (const [rel, blob] of fetched) {
      before.set(rel, blob)
    }
  }

  const newlyCreatedCandidates = [
    ...[...after.entries()]
      .filter(
        ([rel, cur]) => cur !== null && (before.get(rel) ?? null) === null,
      )
      .map(([rel]) => rel),
    ...omittedTooLarge,
  ]
  const ignoredSet =
    newlyCreatedCandidates.length > 0
      ? await checkIgnoredNewPaths(
          repoRoot,
          env,
          newlyCreatedCandidates,
          signal,
        )
      : new Set<string>()
  if (ignoredSet === null) return null

  const files: BashEditDiffFile[] = []
  const changedRelPaths: string[] = []
  const nonIgnoredTooLarge = omittedTooLarge.filter(rel => !ignoredSet.has(rel))
  // Only report a large observed file as `unavailable` if its bytes actually
  // changed relative to the baseline tree (an untouched tracked large file
  // that merely got an inotify event must not flip the diff to unavailable).
  const keptTooLarge =
    nonIgnoredTooLarge.length > 0
      ? await filterChangedLargePaths(
          repoRoot,
          env,
          tree,
          nonIgnoredTooLarge,
          signal,
        )
      : []
  if (keptTooLarge === null) return null

  for (const [rel, afterRaw] of after) {
    if (ignoredSet.has(rel)) continue
    const beforeBuf = before.get(rel) ?? null
    if (beforeBuf === null && afterRaw === null) continue
    const afterBuf =
      afterRaw !== null && fromHost.has(rel) && !isBinaryBuffer(afterRaw)
        ? Buffer.from(
            afterRaw.toString('utf8').replaceAll('\r\n', '\n'),
            'utf8',
          )
        : afterRaw
    if (beforeBuf !== null && afterBuf !== null && beforeBuf.equals(afterBuf)) {
      continue
    }
    changedRelPaths.push(rel)
    if (
      files.length >= MAX_DIFF_FILES ||
      isBinaryBuffer(beforeBuf) ||
      isBinaryBuffer(afterBuf)
    ) {
      continue
    }
    const beforeStr = beforeBuf?.toString('utf8') ?? ''
    const afterStr = afterBuf?.toString('utf8') ?? ''
    if (beforeStr === '' && afterStr === '') {
      files.push({
        filePath: join(repoRoot, rel),
        hunks: [],
        ...(beforeBuf === null ? { created: true } : { deleted: true }),
      })
      continue
    }
    const hunks = buildDiffHunksFromStrings(rel, beforeStr, afterStr)
    if (!hunksFit(hunks)) continue
    files.push({
      filePath: join(repoRoot, rel),
      hunks,
      ...(beforeBuf === null ? { created: true } : {}),
      ...(afterBuf === null ? { deleted: true } : {}),
    })
  }

  const totalChanged = changedRelPaths.length + keptTooLarge.length
  if (totalChanged === 0) {
    return { files: [], moreFiles: 0 }
  }
  const changedFiles = [...changedRelPaths, ...keptTooLarge]
    .slice(0, MAX_CHANGED_FILES)
    .map(rel => join(repoRoot, rel))
  return {
    files,
    moreFiles: Math.max(0, totalChanged - files.length),
    changedFiles,
    ...(keptTooLarge.length > 0 ? { unavailable: true } : {}),
  }
}

/**
 * densable S5t + Official 2.1.327 #418 + Official 2.1.334 #24/#275/#301:
 * When watch data is complete (e.g. Linux recursive watcher without overflow),
 * compute diffs directly via `observedPaths` + `resolveRecordedBeforeContent`
 * (falling back to git `cat-file` only for `needsGitLookup`, including all
 * symlinks). Otherwise fall back to private-index `diff-tree -r --raw -p`.
 */
export async function diffBashEditDiffSnapshot(
  snapshot: BashEditDiffSnapshot,
  signal?: AbortSignal,
  opts?: {
    readFileState?: ReadFileStateLike
  },
): Promise<BashEditDiff> {
  const { repoRoot, gitDirectory, tree, commandStartedAt } = snapshot
  const env = { GIT_DIR: gitDirectory, GIT_WORK_TREE: repoRoot }
  try {
    const directWatchDiff = await tryComputeDirectObservedDiff(
      snapshot,
      env,
      signal,
      opts?.readFileState,
    )
    if (directWatchDiff !== null) {
      if (!directWatchDiff.unavailable) {
        recordBashEditDiffQuickSuccess(repoRoot)
      }
      return directWatchDiff
    }

    const nextTree = await syncPrivateIndexAndWriteTree(repoRoot, env, signal)
    if (!nextTree) {
      return { files: [], moreFiles: 0, unavailable: true }
    }
    if (nextTree === tree) {
      return { files: [], moreFiles: 0 }
    }
    const { stdout, code } = await runGit(
      [
        'diff-tree',
        '-r',
        '--raw',
        '-p',
        '--no-color',
        '--no-renames',
        tree,
        nextTree,
      ],
      { cwd: repoRoot, env, timeout: BASH_EDIT_DIFF_LONG_TIMEOUT_MS, signal },
    )
    if (code !== 0) {
      return { files: [], moreFiles: 0, unavailable: true }
    }
    const status = new Map<string, string>()
    const emptyByPath = new Set<string>()
    const oldSymlinkOrTypeChangePaths = new Set<string>()
    for (const match of stdout.matchAll(
      /^:(\d{6}) (\d{6}) (\S+) (\S+) ([A-Z])\t(.+)$/gm,
    )) {
      const oldMode = match[1] ?? ''
      const oldOid = match[3] ?? ''
      const newOid = match[4] ?? ''
      const statusCode = match[5] ?? 'M'
      const path = unescapeGitPath(match[6] ?? '')
      if (!path) continue
      status.set(path, statusCode)
      if (oldMode === '120000' || statusCode === 'T') {
        oldSymlinkOrTypeChangePaths.add(path)
      }
      if (
        (statusCode === 'A' && EMPTY_BLOB_SHAS.has(newOid)) ||
        (statusCode === 'D' && EMPTY_BLOB_SHAS.has(oldOid))
      ) {
        emptyByPath.add(path)
      }
    }
    const hunkMap = parseDiffTreeHunks(stdout)
    // Official 2.1.332 #24: inspect changed paths without following symlinks so
    // any symlink paths (including symlink-to-regular-file type changes with
    // oldMode 120000 or status 'T') compare link targets via git diff-tree and
    // NEVER resolve against dereferenced `readFileState` target contents, while
    // regular files with a pre-command `readFileState` baseline can directly
    // compute hunks from `before` vs current disk bytes.
    if (status.size > 0 && opts?.readFileState) {
      const symlinkPaths = new Set<string>(oldSymlinkOrTypeChangePaths)
      const observedAfter = new Map<string, Buffer>()
      for (const rel of status.keys()) {
        if (symlinkPaths.has(rel)) continue
        const obs = await readObservedFileOrLink(
          join(repoRoot, rel),
          MAX_HUNK_CHARS,
        )
        if (typeof obs === 'object' && obs !== null && 'link' in obs) {
          symlinkPaths.add(rel)
        } else if (Buffer.isBuffer(obs)) {
          observedAfter.set(rel, obs)
        }
      }
      const { before, fromHost } = resolveRecordedBeforeContent({
        repoRoot,
        paths: status.keys(),
        symlinkPaths,
        readFileState: opts.readFileState,
        commandStartedAt: commandStartedAt ?? Date.now(),
      })
      for (const rel of fromHost) {
        if (symlinkPaths.has(rel)) continue
        const beforeBuf = before.get(rel)
        const afterBuf = observedAfter.get(rel)
        if (
          beforeBuf &&
          afterBuf &&
          !isBinaryBuffer(beforeBuf) &&
          !isBinaryBuffer(afterBuf)
        ) {
          const normalizedAfter = afterBuf
            .toString('utf8')
            .replaceAll('\r\n', '\n')
          const directHunks = buildDiffHunksFromStrings(
            rel,
            beforeBuf.toString('utf8'),
            normalizedAfter,
          )
          if (directHunks.length > 0 && hunksFit(directHunks)) {
            hunkMap.set(rel, directHunks)
          }
        }
      }
    }
    const files: BashEditDiffFile[] = []
    for (const rel of emptyByPath) {
      if (files.length >= MAX_DIFF_FILES) break
      const statusCode = status.get(rel)
      files.push({
        filePath: join(repoRoot, rel),
        hunks: [],
        ...(statusCode === 'A' ? { created: true } : { deleted: true }),
      })
    }
    for (const [rel, hunks] of hunkMap) {
      if (files.length >= MAX_DIFF_FILES) break
      if (emptyByPath.has(rel)) continue
      if (!hunksFit(hunks)) continue
      const statusCode = status.get(rel)
      if (statusCode === undefined) continue
      files.push({
        filePath: join(repoRoot, rel),
        hunks: hunks.map(h => ({
          ...h,
          lines: h.lines.filter(line => line !== ''),
        })),
        ...(statusCode === 'A' ? { created: true } : {}),
        ...(statusCode === 'D' ? { deleted: true } : {}),
      })
    }
    const changedFiles = [...status.keys()]
      .slice(0, MAX_CHANGED_FILES)
      .map(rel => join(repoRoot, rel))
    return {
      files,
      moreFiles: Math.max(
        0,
        Math.max(status.size, hunkMap.size) - files.length,
      ),
      changedFiles,
    }
  } catch (e) {
    logForDebugging(`bashEditDiff: diff failed: ${String(e)}`)
    return { files: [], moreFiles: 0, unavailable: true }
  } finally {
    await disposeBashEditDiffSnapshot(snapshot)
  }
}

export function getOmittedBashEditDiffPaths(
  diff: BashEditDiff,
  maxNames?: number,
): string[] {
  const shown = new Set(diff.files.map(f => f.filePath))
  const omitted = (diff.changedFiles ?? []).filter(p => !shown.has(p))
  return maxNames === undefined ? omitted : omitted.slice(0, maxNames)
}

export function formatBashEditDiffForToolResult(
  diff: BashEditDiff | undefined,
): string {
  if (!diff || diff.skipped) return ''
  const hasShown = (diff.files?.length ?? 0) > 0
  const hasMore = diff.moreFiles > 0
  if (!hasShown && !hasMore) return ''
  const parts: string[] = ['<bash_edit_diff>']
  for (const file of diff.files) {
    const flag = file.created ? ' created' : file.deleted ? ' deleted' : ''
    parts.push(`File${flag}: ${file.filePath}`)
    for (const hunk of file.hunks) {
      parts.push(
        `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      )
      parts.push(...hunk.lines.filter(line => line !== ''))
    }
  }
  if (hasMore) {
    const omittedPaths = getOmittedBashEditDiffPaths(diff)
    if (hasShown) {
      parts.push(`… ${diff.moreFiles} more file(s) not shown`)
    } else {
      parts.push(
        `${diff.moreFiles} ${diff.moreFiles === 1 ? 'file' : 'files'} changed (binary, mode only or too large to show)`,
      )
    }
    for (const omitted of omittedPaths) {
      parts.push(`  ${omitted}`)
    }
    const unshownCount = diff.moreFiles - omittedPaths.length
    if (omittedPaths.length > 0 && unshownCount > 0) {
      parts.push(
        `… ${unshownCount} more ${unshownCount === 1 ? 'file' : 'files'}`,
      )
    }
  }
  parts.push('</bash_edit_diff>')
  return parts.join('\n')
}

export type ObservedFileOrLink =
  | Buffer
  | { link: Buffer }
  | 'missing'
  | 'not-a-file'
  | 'too-large'
  | 'unreadable'

/**
 * Official 2.1.332 #24 (`Wsr` / `ysr`): read an observed path without following
 * symlinks so symlinks yield `{ link: Buffer }` (readlink bytes) rather than
 * dereferenced target file content.
 */
export async function readObservedFileOrLink(
  filePath: string,
  maxBytes: number,
  platform: string = getPlatform(),
): Promise<ObservedFileOrLink> {
  const readLinkBytes = async (): Promise<ObservedFileOrLink> => {
    try {
      const target = await readlink(filePath, { encoding: 'buffer' })
      if (target.length > maxBytes) return 'too-large'
      return {
        link:
          platform === 'windows'
            ? Buffer.from(target.toString('utf8').replaceAll('\\', '/'))
            : target,
      }
    } catch {
      return 'unreadable'
    }
  }
  if (platform === 'windows') {
    const st = await lstat(filePath).catch(() => null)
    if (st?.isSymbolicLink()) return readLinkBytes()
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    const flags =
      fsConstants.O_RDONLY |
      (platform === 'windows'
        ? 0
        : (fsConstants.O_NOFOLLOW ?? 0) |
          (fsConstants.O_NONBLOCK ?? 0) |
          (fsConstants.O_NOCTTY ?? 0))
    handle = await open(filePath, flags)
    const st = await handle.stat()
    if (!st.isFile()) return 'not-a-file'
    if (st.size > maxBytes) return 'too-large'
    const buf = await handle.readFile()
    return buf.length > maxBytes ? 'too-large' : buf
  } catch (err) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? (err as { code?: unknown }).code
        : undefined
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing'
    if (code === 'ELOOP') return readLinkBytes()
    if (code === 'EISDIR') return 'not-a-file'
    return 'unreadable'
  } finally {
    await handle?.close().catch(() => {})
  }
}

export type RecordedReadFileEntry = {
  content: string
  timestamp: number
  isFullFile?: boolean
}

/**
 * Official 2.1.332 #24 (`E9i` / `Isr`): resolve the "before" bytes for each
 * observed path. When `symlinkPaths.has(relPath)` is true (i.e. the path on
 * disk is a symlink), NEVER use `readFileState` (which holds dereferenced
 * target content from a prior Read through the symlink); fall back to
 * `lastSeen` or git `cat-file` (`missingFromCache`).
 */
function isEntryFullReadForBashEditDiff(
  entry: RecordedReadFileEntry | FileState,
): boolean {
  if ('isFullFile' in entry && entry.isFullFile !== undefined) {
    return entry.isFullFile
  }
  if ('offset' in entry || 'limit' in entry || 'isPartialView' in entry) {
    return isFullEnoughFileRead(entry as FileState)
  }
  return true
}

export function resolveRecordedBeforeContent(params: {
  repoRoot: string
  paths: Iterable<string>
  symlinkPaths: ReadonlySet<string>
  readFileState?: ReadFileStateLike
  lastSeen?: ReadonlyMap<string, { content: Buffer | null; at: number }>
  basePaths?: ReadonlySet<string> | null
  commandStartedAt: number
}): {
  before: Map<string, Buffer | null>
  fromHost: Set<string>
  needsGitLookup: string[]
} {
  const before = new Map<string, Buffer | null>()
  const fromHost = new Set<string>()
  const needsGitLookup: string[] = []
  for (const relPath of params.paths) {
    const prev = params.lastSeen?.get(relPath)
    const readEntry = params.symlinkPaths.has(relPath)
      ? undefined
      : params.readFileState?.get(join(params.repoRoot, relPath))
    if (
      readEntry &&
      readEntry.content !== '' &&
      isEntryFullReadForBashEditDiff(readEntry) &&
      readEntry.timestamp < params.commandStartedAt &&
      (!prev || readEntry.timestamp > prev.at)
    ) {
      before.set(relPath, Buffer.from(readEntry.content, 'utf8'))
      fromHost.add(relPath)
    } else if (prev) {
      before.set(relPath, prev.content)
    } else if (params.basePaths && !params.basePaths.has(relPath)) {
      before.set(relPath, null)
    } else {
      needsGitLookup.push(relPath)
    }
  }
  return { before, fromHost, needsGitLookup }
}

export type LinuxDirWatchState = {
  root: string
  realRoot: string
  watchers: Map<string, FSWatcher>
  ignored: Set<string>
  pending?: Set<Promise<void>>
  failed: boolean
  overflow?: boolean
  maxWatches: number
  onChangedPath: (changedPath: string) => void
  attachWatch: (dirPath: string) => boolean
}

function closeAllLinuxWatchers(state: LinuxDirWatchState): void {
  for (const watcher of state.watchers.values()) {
    try {
      watcher.close()
    } catch {
      // ignore close errors
    }
  }
  state.watchers.clear()
}

function isUnderIgnoredDir(state: LinuxDirWatchState, target: string): boolean {
  if (state.ignored.size === 0) return false
  if (state.ignored.has(target)) return true
  for (const ignoredDir of state.ignored) {
    if (target.startsWith(ignoredDir + sep)) {
      return true
    }
  }
  return false
}

export function trackPendingLinuxDirWatch(
  state: LinuxDirWatchState,
  promise: Promise<void>,
): void {
  const pending = (state.pending ??= new Set())
  const tracked = promise
    .catch(() => {
      state.failed = true
      closeAllLinuxWatchers(state)
    })
    .finally(() => {
      pending.delete(tracked)
    })
  pending.add(tracked)
}

export async function awaitPendingLinuxDirWatches(
  state: LinuxDirWatchState,
  timeoutMs = BASH_EDIT_DIFF_WATCH_SETTLE_TIMEOUT_MS,
): Promise<boolean> {
  if (state.failed) return false
  const pending = state.pending
  if (!pending || pending.size === 0) return true
  const deadline = Date.now() + timeoutMs
  while (pending.size > 0) {
    if (state.failed) return false
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      state.failed = true
      closeAllLinuxWatchers(state)
      return false
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = await Promise.race([
      Promise.all([...pending]).then(() => false),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(true), remaining)
      }),
    ])
    if (timer !== undefined) clearTimeout(timer)
    if (timedOut) {
      state.failed = true
      closeAllLinuxWatchers(state)
      return false
    }
  }
  return !state.failed
}

/**
 * Official 2.1.334 `vrr` (`chunk-gd6s5pqh.js @6099421`): collect git-ignored
 * directories so Linux recursive inotify watching skips `node_modules` and
 * other heavy ignored subtrees instead of exhausting `maxWatches`.
 */
export async function collectIgnoredLinuxWatchDirs(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const ignored = new Set<string>()
  const result = await runGit(
    [
      'status',
      '--porcelain=v2',
      '-z',
      '--untracked-files=normal',
      '--ignored=matching',
      '--no-renames',
      '--ignore-submodules=all',
    ],
    {
      cwd: repoRoot,
      env,
      timeout: BASH_EDIT_DIFF_SHORT_TIMEOUT_MS,
      signal,
    },
  )
  if (result.code !== 0) {
    return ignored
  }
  for (const entry of result.stdout.split('\0')) {
    if (entry.startsWith('! ') && entry.endsWith('/')) {
      const rel = entry.slice(2, -1)
      if (rel.length > 0) {
        ignored.add(join(repoRoot, rel))
      }
    }
  }
  return ignored
}

/**
 * Official 2.1.334 (`Asr`/`Psr`/`Isr` in `chunk-gd6s5pqh.js @6129877`):
 * Recursively attach `linuxWatcher` across non-ignored subdirectories beneath
 * `startDir` (skipping `.git` and symlinks), marking `state.failed = true` and
 * closing all opened watchers if `state.maxWatches` is exceeded or `attachWatch`
 * fails.
 */
export async function attachLinuxDirWatchTree(
  state: LinuxDirWatchState,
  startDir: string,
): Promise<void> {
  const queue: string[] = [startDir]
  while (queue.length > 0) {
    if (state.failed) return
    const dir = queue.shift()!
    if (isUnderIgnoredDir(state, dir) || state.watchers.has(dir)) continue
    if (state.watchers.size >= state.maxWatches || !state.attachWatch(dir)) {
      state.failed = true
      closeAllLinuxWatchers(state)
      return
    }
    let entries: Array<{
      name: string | Buffer
      isDirectory: () => boolean
      isSymbolicLink: () => boolean
    }>
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (state.failed) return
      const name = String(entry.name)
      if (name === '.git' || entry.isSymbolicLink() || !entry.isDirectory()) {
        continue
      }
      const childPath = join(dir, name)
      if (!isUnderIgnoredDir(state, childPath)) {
        queue.push(childPath)
      }
    }
  }
}

function closeWatchersUnder(
  watchers: Map<string, FSWatcher>,
  dirPath: string,
): void {
  const prefix = dirPath + sep
  for (const [key, watcher] of [...watchers]) {
    if (key === dirPath || key.startsWith(prefix)) {
      watcher.close()
      watchers.delete(key)
    }
  }
}

/**
 * Official 2.1.333 #275 (`Tve`): on Linux inotify, when a folder is removed
 * and immediately re-created by a command (`rm -rf dir && mkdir dir && ...`),
 * the initial `lstat(dir)` during the `rename` handler can return ENOENT.
 * Wait `recheckDelayMs` (`Yrr = 5ms`), re-check `lstat` if the parent is still
 * watched, verify `realpath`, re-attach the watcher, and record newly created
 * files inside the re-created folder.
 */
export async function reattachRecreatedLinuxDirWatch(
  state: LinuxDirWatchState,
  dirPath: string,
  recheckDelayMs = BASH_EDIT_DIFF_RECREATED_DIR_RECHECK_MS,
): Promise<void> {
  if (state.failed || isUnderIgnoredDir(state, dirPath)) return
  const hadWatcher = state.watchers.has(dirPath)
  if (hadWatcher) {
    closeWatchersUnder(state.watchers, dirPath)
    state.onChangedPath(dirPath + sep)
  }
  let statResult = await lstat(dirPath).catch(() => null)
  const wasRecreated = statResult === null && hadWatcher
  if (wasRecreated) {
    await new Promise<void>(resolve => setTimeout(resolve, recheckDelayMs))
    if (state.watchers.has(dirname(dirPath))) {
      statResult = await lstat(dirPath).catch(() => null)
    }
  }
  if (
    statResult === null ||
    !statResult.isDirectory() ||
    state.failed ||
    state.watchers.has(dirPath) ||
    isUnderIgnoredDir(state, dirPath)
  ) {
    return
  }
  if (state.watchers.size >= state.maxWatches || !state.attachWatch(dirPath)) {
    state.failed = true
    closeAllLinuxWatchers(state)
    return
  }
  let entries: Array<{ name: string | Buffer; isDirectory: () => boolean }>
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch {
    return
  }
  if (wasRecreated) {
    const resolvedDir = await realpath(dirPath).catch(() => null)
    const expectedDir =
      dirPath === state.root
        ? state.realRoot
        : dirPath.startsWith(state.root + sep)
          ? join(state.realRoot, dirPath.slice(state.root.length + 1))
          : dirPath
    if (resolvedDir === null || resolvedDir !== expectedDir) {
      closeWatchersUnder(state.watchers, dirPath)
      return
    }
  }
  if (isUnderIgnoredDir(state, dirPath)) return
  for (const entry of entries) {
    if (state.failed) return
    const entryName = String(entry.name)
    const childPath = join(dirPath, entryName)
    if (entry.isDirectory()) {
      if (entryName !== '.git' && !isUnderIgnoredDir(state, childPath)) {
        await reattachRecreatedLinuxDirWatch(state, childPath, recheckDelayMs)
      }
    } else {
      state.onChangedPath(childPath)
    }
  }
}

export function createSimpleLinuxDirWatcher(
  root: string,
  realRoot: string,
  onChangedPath: (changedPath: string) => void,
): LinuxDirWatchState {
  const state: LinuxDirWatchState = {
    root,
    realRoot,
    watchers: new Map(),
    ignored: new Set(),
    pending: new Set(),
    failed: false,
    maxWatches: 30_000,
    onChangedPath,
    attachWatch(dirPath: string): boolean {
      if (state.failed) return false
      try {
        const w = fsWatch(dirPath, { persistent: false }, (event, filename) => {
          if (state.failed) return
          const full =
            typeof filename === 'string' && filename.length > 0
              ? join(dirPath, filename)
              : null
          if (full && isUnderIgnoredDir(state, full)) return
          if (full && event === 'rename') {
            trackPendingLinuxDirWatch(
              state,
              reattachRecreatedLinuxDirWatch(state, full),
            )
          }
          if (full) {
            onChangedPath(full)
          }
        })
        if (state.failed) {
          w.close()
          return false
        }
        w.on('error', () => {
          if (state.watchers.get(dirPath) === w) {
            state.watchers.delete(dirPath)
          }
          w.close()
        })
        state.watchers.set(dirPath, w)
        return true
      } catch {
        return false
      }
    },
  }
  return state
}

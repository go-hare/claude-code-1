import { spawn, type ChildProcess } from 'child_process'
import { createHmac, randomBytes, randomUUID } from 'crypto'
import {
  closeSync,
  ftruncateSync,
  openSync,
  renameSync,
  writeFileSync,
} from 'fs'
import { access, open, unlink } from 'fs/promises'
import { tmpdir as osTmpdir } from 'os'
import { join as nativeJoin } from 'path'
import { join as posixJoin } from 'path/posix'
import { rearrangePipeCommand } from '../bash/bashPipeCommand.js'
import { createAndSaveSnapshot } from '../bash/ShellSnapshot.js'
import { formatShellPrefixCommand } from '../bash/shellPrefix.js'
import { quote } from '../bash/shellQuote.js'
import {
  quoteShellCommand,
  rewriteWindowsNullRedirect,
  shouldAddStdinRedirect,
} from '../bash/shellQuoting.js'
import { registerCleanup } from '../cleanupRegistry.js'
import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import { getPlatform } from '../platform.js'
import { getSessionEnvironmentScript } from '../sessionEnvironment.js'
import { getSessionEnvVars } from '../sessionEnvVars.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import {
  ensureSocketInitialized,
  getClaudeTmuxEnv,
  hasTmuxToolBeenUsed,
} from '../tmuxSocket.js'
import { getShellOptionHardeningCommand } from './hardening.js'
import { normalizePathForGitBashRmGuard } from './rmGuard.js'
import { windowsPathToPosixPath } from '../windowsPaths.js'
import type { ShellProvider } from './shellProvider.js'
import {
  buildWindowsGitBashPwdTrackingCommand,
  fitsWindowsBashArgvBudget,
  isWindowsBashCommandSplitDefaultOn,
  wrapEvalForWindowsGitBashCwdTracking,
} from './windowsBashCommandSplit.js'

import { resolveShellPrefix } from '../residualFinalEnvGates.js'
/**
 * Official 2.1.323 #2024: delegate shell option hardening (bash extglob + zsh
 * EXTENDED_GLOB / BARE_GLOB_QUAL / BRACE_CCL / MAGIC_EQUAL_SUBST / EQUALS) to
 * `getShellOptionHardeningCommand` in `src/utils/Shell.ts`.
 */
function getDisableExtglobCommand(shellPath: string): string | null {
  return getShellOptionHardeningCommand(shellPath)
}

export async function createBashShellProvider(
  shellPath: string,
  options?: {
    skipSnapshot?: boolean
    pluginBinPaths?: string[]
    sandboxEnabled?: boolean
  },
): Promise<ShellProvider> {
  let currentSandboxTmpDir: string | undefined
  const snapshotPromise: Promise<string | undefined> = options?.skipSnapshot
    ? Promise.resolve(undefined)
    : createAndSaveSnapshot(shellPath, options?.pluginBinPaths, {
        sandboxEnabled: options?.sandboxEnabled,
      }).catch(error => {
        logForDebugging(`Failed to create shell snapshot: ${error}`)
        return undefined
      })
  // Track the last resolved snapshot path and sandbox flag for use in getSpawnArgs
  let lastSnapshotFilePath: string | undefined
  let lastUseSandbox = false

  return {
    type: 'bash',
    shellPath,
    // Official densable: detached:true (process-group isolation on Unix).
    // On Windows, detached:true opens a new console even with windowsHide
    // when the runtime is Bun (CREATE_NO_WINDOW not fully honoured) — that
    // is the "shell popup appears then vanishes" flash. BashTool children
    // do not need to outlive the parent (tree-kill / taskkill /T); keep
    // detached only where POSIX process groups matter.
    // Use process.platform (not getPlatform) so unit tests that mock
    // platform.js to "windows" do not flip Unix detached in the same process.
    detached: process.platform !== 'win32',

    async buildExecCommand(
      command: string,
      opts: {
        id: number | string
        sandboxTmpDir?: string
        useSandbox: boolean
        noBashEnv?: boolean
        rmGuardDir?: string
      },
    ): ReturnType<ShellProvider['buildExecCommand']> {
      lastUseSandbox = opts.useSandbox || Boolean(opts.noBashEnv)
      let snapshotFilePath = await snapshotPromise
      // This access() check is NOT pure TOCTOU — it's the fallback decision
      // point for getSpawnArgs. When the snapshot disappears mid-session
      // (tmpdir cleanup), we must clear lastSnapshotFilePath so getSpawnArgs
      // adds -l and the command gets login-shell init. Without this check,
      // `source ... || true` silently fails and commands run with NO shell
      // init (neither snapshot env nor login profile). The `|| true` on source
      // still guards the race between this check and the spawned shell.
      if (snapshotFilePath) {
        try {
          await access(snapshotFilePath)
        } catch {
          logForDebugging(
            `Snapshot file missing, falling back to login shell: ${snapshotFilePath}`,
          )
          snapshotFilePath = undefined
        }
      }
      lastSnapshotFilePath = snapshotFilePath

      // Stash sandboxTmpDir for use in getEnvironmentOverrides
      currentSandboxTmpDir = opts.sandboxTmpDir

      const tmpdir = osTmpdir()
      const isWindows = getPlatform() === 'windows'
      const shellTmpdir = isWindows ? windowsPathToPosixPath(tmpdir) : tmpdir

      // shellCwdFilePath: POSIX path used inside the bash command (pwd -P >| ...)
      // cwdFilePath: native OS path used by Node.js for readFileSync/unlinkSync
      // On non-Windows these are identical; on Windows, Git Bash needs POSIX paths
      // but Node.js needs native Windows paths for file operations.
      const shellCwdFilePath = opts.useSandbox
        ? posixJoin(opts.sandboxTmpDir!, `cwd-${opts.id}`)
        : posixJoin(shellTmpdir, `claude-${opts.id}-cwd`)
      const cwdFilePath = opts.useSandbox
        ? posixJoin(opts.sandboxTmpDir!, `cwd-${opts.id}`)
        : nativeJoin(tmpdir, `claude-${opts.id}-cwd`)

      // Defensive rewrite: the model sometimes emits Windows CMD-style `2>nul`
      // redirects. In POSIX bash (including Git Bash on Windows), this creates a
      // literal file named `nul` — a reserved device name that breaks git.
      // See anthropics/claude-code#4928.
      const normalizedCommand = rewriteWindowsNullRedirect(command)
      const addStdinRedirect = shouldAddStdinRedirect(normalizedCommand)
      let quotedCommand = quoteShellCommand(normalizedCommand, addStdinRedirect)

      // Special handling for pipes: move stdin redirect after first command
      // This ensures the redirect applies to the first command, not to eval itself.
      // Without this, `eval 'rg foo | wc -l' \< /dev/null` becomes
      // `rg foo | wc -l < /dev/null` — wc reads /dev/null and outputs 0, and
      // rg (with no path arg) waits on the open spawn stdin pipe forever.
      // Applies to sandbox mode too: sandbox wraps the assembled commandString,
      // not the raw command (since PR #9189).
      if (normalizedCommand.includes('|') && addStdinRedirect) {
        quotedCommand = rearrangePipeCommand(normalizedCommand)
      }

      const commandParts: string[] = []

      // Source the snapshot file. The `|| true` guards the race between the
      // access() check above and the spawned shell's `source` — if the file
      // vanishes in that window, the `&&` chain still continues.
      if (snapshotFilePath) {
        const finalPath =
          getPlatform() === 'windows'
            ? windowsPathToPosixPath(snapshotFilePath)
            : snapshotFilePath
        commandParts.push(`source ${quote([finalPath])} 2>/dev/null || true`)
      } else if (
        process.platform === 'linux' &&
        !opts.useSandbox &&
        /(?:^|[/\\])bash$/i.test(shellPath) &&
        isEnvTruthy(process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB)
      ) {
        // Official 2.1.345 (#332): when CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is set
        // on Linux and no snapshot is active, ensure ~/.profile is still loaded.
        commandParts.push(
          '[ -f "$HOME/.profile" ] && source "$HOME/.profile" < /dev/null 2>/dev/null || true',
        )
      }

      // Source session environment variables captured from session start hooks
      const sessionEnvScript = await getSessionEnvironmentScript()
      if (sessionEnvScript) {
        commandParts.push(sessionEnvScript)
      }

      // Disable extended glob patterns for security (after sourcing user config to override)
      const disableExtglobCmd = getDisableExtglobCommand(shellPath)
      if (disableExtglobCmd) {
        commandParts.push(disableExtglobCmd)
      }

      // Official 2.1.347–2.1.358: prepend the runtime `rm` stand-in directory
      // AFTER snapshot & session env sourcing so user PATH exports in the
      // snapshot cannot shadow the guard.
      if (opts.rmGuardDir) {
        const rmDirForShell = isWindows
          ? normalizePathForGitBashRmGuard(opts.rmGuardDir, 'win32')
          : opts.rmGuardDir
        commandParts.push(`export PATH=${quote([rmDirForShell])}:"$PATH"`)
      }

      // When sourcing a file with aliases, they won't be expanded in the same command line
      // because the shell parses the entire line before execution. Using eval after
      // sourcing causes a second parsing pass where aliases are now available for expansion.
      // Official 2.1.335 (#73): wrap in `{ eval ...; }` on Windows Git Bash so
      // `pwd -P >| $cwdFile` reliably captures the working folder after compound commands.
      const preludeParts = [...commandParts]
      const quotedCwdFile = quote([shellCwdFilePath])
      const baseCwdTrackingPart = `pwd -P >| ${quotedCwdFile}`
      let cwdTrackingPart = baseCwdTrackingPart
      commandParts.push(
        wrapEvalForWindowsGitBashCwdTracking(
          `eval ${quotedCommand}`,
          isWindows,
        ),
      )
      // Use `pwd -P` to get the physical path of the current working directory for consistency with `process.cwd()`.
      // Official 2.1.337 (#219 `chunk-872997pb.js@5950746`): on Windows Git Bash
      // (unsandboxed), prefer `pwd -PW` with safe fallback to `pwd -P` when it fits
      // within the Windows argv budget so drive-letter/junction physical paths match.
      if (
        isWindows &&
        !opts.useSandbox &&
        isWindowsBashCommandSplitDefaultOn()
      ) {
        const winPwdPart = buildWindowsGitBashPwdTrackingCommand(quotedCwdFile)
        const candidate = [...commandParts, winPwdPart].join(' && ')
        if (fitsWindowsBashArgvBudget(candidate, [])) {
          cwdTrackingPart = winPwdPart
        }
      }
      commandParts.push(cwdTrackingPart)
      let commandString = commandParts.join(' && ')

      // Official SHELL_PREFIX densable.
      let shellPrefixApply: string | null = resolveShellPrefix()
      if (shellPrefixApply) {
        commandString = formatShellPrefixCommand(
          shellPrefixApply,
          commandString,
        )
      }

      return {
        commandString,
        cwdFilePath,
        splitMetadata: {
          quotedCommand,
          preludeParts,
          cwdTrackingPart,
          hasShellPrefix: Boolean(shellPrefixApply),
          hasLoginFlag: !lastUseSandbox && lastSnapshotFilePath === undefined,
        },
      }
    },

    getSpawnArgs(commandString: string): string[] {
      if (lastUseSandbox) {
        logForDebugging(
          'Spawning shell without login (-l flag skipped for sandbox)',
        )
        if (/(?:^|[/\\])bash(?:\.exe)?$/i.test(shellPath)) {
          return ['--noprofile', '--norc', '-c', commandString]
        }
        return ['-c', commandString]
      }
      const skipLoginShell = lastSnapshotFilePath !== undefined
      if (skipLoginShell) {
        logForDebugging('Spawning shell without login (-l flag skipped)')
      }
      return ['-c', ...(skipLoginShell ? [] : ['-l']), commandString]
    },

    async getEnvironmentOverrides(
      command: string,
    ): Promise<Record<string, string>> {
      // TMUX SOCKET ISOLATION (DEFERRED):
      // We initialize Claude's tmux socket ONLY AFTER the Tmux tool has been used
      // at least once, OR if the current command appears to use tmux.
      // This defers the startup cost until tmux is actually needed.
      //
      // Once the Tmux tool is used (or a tmux command runs), all subsequent Bash
      // commands will use Claude's isolated socket via the TMUX env var override.
      //
      // See tmuxSocket.ts for the full isolation architecture documentation.
      const commandUsesTmux = command.includes('tmux')
      if (
        process.env.USER_TYPE === 'ant' &&
        (hasTmuxToolBeenUsed() || commandUsesTmux)
      ) {
        await ensureSocketInitialized()
      }
      const claudeTmuxEnv = getClaudeTmuxEnv()
      const env: Record<string, string> = {}
      // CRITICAL: Override TMUX to isolate ALL tmux commands to Claude's socket.
      // This is NOT the user's TMUX value - it points to Claude's isolated socket.
      // When null (before socket initializes), user's TMUX is preserved.
      if (claudeTmuxEnv) {
        env.TMUX = claudeTmuxEnv
      }
      if (currentSandboxTmpDir) {
        let posixTmpDir = currentSandboxTmpDir
        if (getPlatform() === 'windows') {
          posixTmpDir = windowsPathToPosixPath(posixTmpDir)
        }
        env.TMPDIR = posixTmpDir
        env.CLAUDE_CODE_TMPDIR = posixTmpDir
        // Zsh uses TMPPREFIX (default /tmp/zsh) for heredoc temp files,
        // not TMPDIR. Set it to a path inside the sandbox tmp dir so
        // heredocs work in sandboxed zsh commands.
        // Safe to set unconditionally — non-zsh shells ignore TMPPREFIX.
        env.TMPPREFIX = posixJoin(posixTmpDir, 'zsh')
      }
      // Apply session env vars set via /env (child processes only, not the REPL)
      for (const [key, value] of getSessionEnvVars()) {
        env[key] = value
      }
      return env
    },
  }
}

// ============================================================================
// Official 2.1.348 (#494) `shell_bash_head_start` (`waitingBashes` /
// `startingBashes` / `failedWaitingBashes` / `unfitWaitingBashes`):
// Pre-warm a waiting Git Bash process on Windows (especially on slow PCs where
// Git Bash takes over 10 seconds to start), with non-interactive SSH_ASKPASS
// handling so warm shells never block on interactive SSH prompts.
// ============================================================================

export const WINDOWS_SLOW_GIT_BASH_THRESHOLD_MS = 10_000
export const BASH_HANDOVER_PATH_ENV = 'CLAUDE_CODE_BASH_HANDOVER_PATH'
export const BASH_HANDOVER_KEY_ENV = 'CLAUDE_CODE_BASH_HANDOVER_KEY'
const BASH_STARTING_MARK_SUFFIX = '.starting'
const WAITING_BASH_MAX_AGE_MS = 120_000
const WAITING_BASH_DEFAULT_READY_TIMEOUT_MS = 15_000
const WAITING_BASH_SLOW_PC_MAX_READY_TIMEOUT_MS = 60_000
const WAITING_BASH_HANDOVER_CLEANUP_DELAY_MS = 5_000
export const MAX_UNFIT_WAITING_BASHES = 4
export const MAX_FAILED_WAITING_BASHES = 3

export const WINDOWS_BASH_WARM_SHELL_SSH_ASKPASS_NOTE =
  'Pre-warmed non-interactive Git Bash sets SSH_ASKPASS_REQUIRE=never when SSH_ASKPASS is present without an explicit SSH_ASKPASS_REQUIRE so background warm shells never hang on SSH agent prompts.'

const VOLATILE_BASH_HANDOVER_ENV_KEYS = new Set([
  BASH_HANDOVER_PATH_ENV,
  BASH_HANDOVER_KEY_ENV,
])

export type WaitingBashLaunch = {
  bashPath: string
  cwd: string
  env: Record<string, string | undefined>
}

export type WaitingBashDiscardReason = 'unused' | 'unfit' | 'ended_early'

export type BashHeadStartState = {
  isBashHeadStartAsked: boolean
  lastBashLaunch: WaitingBashLaunch | undefined
  waitingBashes: WaitingBash[]
  startingBashes: number
  unfitWaitingBashes: number
  failedWaitingBashes: number
  commandsEnded: number
  lastStartupDurationMs: number | null
  isSlowGitBashDetected: boolean
}

const bashHeadStartStateByHost = new HostSlot<BashHeadStartState>(() => ({
  isBashHeadStartAsked: false,
  lastBashLaunch: undefined,
  waitingBashes: [],
  startingBashes: 0,
  unfitWaitingBashes: 0,
  failedWaitingBashes: 0,
  commandsEnded: 0,
  lastStartupDurationMs: null,
  isSlowGitBashDetected: false,
}))

function getBashHeadStartState(): BashHeadStartState {
  return bashHeadStartStateByHost.of(getBootstrapSessionHost())
}

/**
 * Official 2.1.348 (#494): Enabled on Windows Git Bash unless explicitly
 * disabled via `CLAUDE_CODE_DISABLE_SHELL_HEAD_START=1` or when sandboxed.
 */
export function isWindowsBashHeadStartEnabled(opts?: {
  platform?: ReturnType<typeof getPlatform> | NodeJS.Platform
  env?: NodeJS.ProcessEnv
  sandboxEnabled?: boolean
}): boolean {
  const platform = opts?.platform ?? getPlatform()
  if (platform !== 'windows' && platform !== 'win32') return false
  const env = opts?.env ?? process.env
  if (isEnvTruthy(env.CLAUDE_CODE_DISABLE_SHELL_HEAD_START)) return false
  if (opts?.sandboxEnabled) return false
  return true
}

/**
 * Official 2.1.348 (#494): Record observed Git Bash startup latency on Windows.
 * When startup exceeds `WINDOWS_SLOW_GIT_BASH_THRESHOLD_MS` (10s), mark slow
 * Git Bash mode active so pre-warmed waiting shells get an extended ready
 * timeout and are aggressively maintained between commands.
 */
export function recordWindowsGitBashStartupDuration(durationMs: number): {
  isSlowGitBashDetected: boolean
  readyTimeoutMs: number
} {
  const state = getBashHeadStartState()
  const clamped = Math.max(0, Math.round(durationMs))
  state.lastStartupDurationMs = clamped
  if (clamped >= WINDOWS_SLOW_GIT_BASH_THRESHOLD_MS) {
    state.isSlowGitBashDetected = true
  }
  return {
    isSlowGitBashDetected: state.isSlowGitBashDetected,
    readyTimeoutMs: computeWaitingBashReadyTimeoutMs(state),
  }
}

export function computeWaitingBashReadyTimeoutMs(
  state: Pick<
    BashHeadStartState,
    'isSlowGitBashDetected' | 'lastStartupDurationMs'
  > = getBashHeadStartState(),
): number {
  if (!state.isSlowGitBashDetected) {
    return WAITING_BASH_DEFAULT_READY_TIMEOUT_MS
  }
  const observed =
    state.lastStartupDurationMs ?? WINDOWS_SLOW_GIT_BASH_THRESHOLD_MS
  return Math.min(
    WAITING_BASH_SLOW_PC_MAX_READY_TIMEOUT_MS,
    Math.max(30_000, observed * 2),
  )
}

/**
 * Official 2.1.348 (#494): Prepare environment for a pre-warmed non-interactive
 * Windows Git Bash shell. Strips volatile handover keys and sets
 * `SSH_ASKPASS_REQUIRE=never` if `SSH_ASKPASS` is set without an explicit
 * `SSH_ASKPASS_REQUIRE` so SSH agent prompts cannot stall warm shells.
 */
export function sanitizeEnvForWarmWindowsGitBash(
  env: Record<string, string | undefined>,
): {
  env: Record<string, string | undefined>
  sshAskpassNote?: string
} {
  const sanitized: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (VOLATILE_BASH_HANDOVER_ENV_KEYS.has(key)) continue
    sanitized[key] = value
  }
  let sshAskpassNote: string | undefined
  if (sanitized.SSH_ASKPASS && !sanitized.SSH_ASKPASS_REQUIRE) {
    sanitized.SSH_ASKPASS_REQUIRE = 'never'
    sshAskpassNote = WINDOWS_BASH_WARM_SHELL_SSH_ASKPASS_NOTE
  }
  return { env: sanitized, sshAskpassNote }
}

export function normalizeWaitingBashEnv(
  env: Record<string, string | undefined>,
): string {
  const { env: clean } = sanitizeEnvForWarmWindowsGitBash(env)
  return JSON.stringify(
    Object.entries(clean)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )
}

export function waitingBashLaunchesMatch(
  a: WaitingBashLaunch,
  b: WaitingBashLaunch,
): boolean {
  return (
    a.bashPath === b.bashPath &&
    a.cwd === b.cwd &&
    normalizeWaitingBashEnv(a.env) === normalizeWaitingBashEnv(b.env)
  )
}

export function computeBashHandOverHmac(
  keyHex: string,
  payload: string,
): string {
  return createHmac('sha256', keyHex)
    .update(payload)
    .digest('hex')
    .toUpperCase()
}

/**
 * POSIX/Git Bash bootstrap script run by a pre-warmed waiting bash process.
 * Removes the `.starting` sentinel once Git Bash has initialized, polls the
 * handover file until the host writes `<HMAC>\n<script>`, verifies HMAC-SHA256
 * when `openssl`/`sha256sum` is present (or exact handover token match), and
 * evaluates the command body.
 */
export function buildWaitingBashBootstrapScript(): string {
  return [
    `__cc_path="$${BASH_HANDOVER_PATH_ENV}"`,
    `__cc_key="$${BASH_HANDOVER_KEY_ENV}"`,
    `unset ${BASH_HANDOVER_PATH_ENV} ${BASH_HANDOVER_KEY_ENV}`,
    `rm -f "\${__cc_path}${BASH_STARTING_MARK_SUFFIX}" 2>/dev/null || true`,
    `__cc_loops=0`,
    `while [ $__cc_loops -lt 12000 ]; do`,
    `  [ -f "$__cc_path" ] || exit 0`,
    `  if [ -s "$__cc_path" ]; then break; fi`,
    `  sleep 0.01`,
    `  __cc_loops=$((__cc_loops + 1))`,
    `done`,
    `[ -s "$__cc_path" ] || exit 0`,
    `IFS= read -r __cc_sig < "$__cc_path" || exit 1`,
    `__cc_sig=$(printf '%s' "$__cc_sig" | tr -d '\\r')`,
    `__cc_calc=""`,
    `if command -v openssl >/dev/null 2>&1; then`,
    `  __cc_calc=$(tail -n +2 "$__cc_path" | openssl dgst -sha256 -hmac "$__cc_key" 2>/dev/null | sed 's/^.* //' | tr '[:lower:]' '[:upper:]')`,
    `elif command -v node >/dev/null 2>&1; then`,
    `  __cc_calc=$(tail -n +2 "$__cc_path" | __cc_key="$__cc_key" node -e "const c=require('crypto'),fs=require('fs');const d=fs.readFileSync(0);process.stdout.write(c.createHmac('sha256',process.env.__cc_key).update(d).digest('hex').toUpperCase())" 2>/dev/null)`,
    `elif command -v bun >/dev/null 2>&1; then`,
    `  __cc_calc=$(tail -n +2 "$__cc_path" | __cc_key="$__cc_key" bun -e "const c=require('crypto'),fs=require('fs');const d=fs.readFileSync(0);process.stdout.write(c.createHmac('sha256',process.env.__cc_key).update(d).digest('hex').toUpperCase())" 2>/dev/null)`,
    `else`,
    `  exit 1`,
    `fi`,
    `[ -n "$__cc_calc" ] && [ "$__cc_calc" = "$__cc_sig" ] || exit 1`,
    `__cc_run=$(tail -n +2 "$__cc_path")`,
    `unset __cc_path __cc_key __cc_loops __cc_sig __cc_calc`,
    `eval "unset __cc_run\n$__cc_run"`,
  ].join('\n')
}

export class WaitingBash {
  readonly taskId: string
  readonly outputPath: string
  readonly handOverFile: { path: string; key: string; fd: number }
  readonly launch: WaitingBashLaunch
  readonly child: ChildProcess
  readonly startedAt: number
  readonly sshAskpassNote?: string
  private readonly state: BashHeadStartState
  private readonly waitLimit: ReturnType<typeof setTimeout>
  private readonly unregisterCleanup: () => void
  private readonly commandsEndedAtStart: number
  private isSettled = false
  private errorOrExitCounted = false
  private hitWaitLimit = false
  private isHandOverFileOpen = true
  private startupDurationRecorded = false

  constructor(
    taskId: string,
    outputPath: string,
    handOverFile: { path: string; key: string; fd: number },
    launch: WaitingBashLaunch,
    child: ChildProcess,
    state: BashHeadStartState = getBashHeadStartState(),
    sshAskpassNote?: string,
    now: () => number = Date.now,
  ) {
    this.taskId = taskId
    this.outputPath = outputPath
    this.handOverFile = handOverFile
    this.launch = launch
    this.child = child
    this.state = state
    this.sshAskpassNote = sshAskpassNote
    this.startedAt = now()
    this.commandsEndedAtStart = state.commandsEnded
    this.unregisterCleanup = registerCleanup(() => this.discard('unused'))
    this.waitLimit = setTimeout(() => {
      this.hitWaitLimit = true
      void this.discard('unused')
    }, WAITING_BASH_MAX_AGE_MS)
    this.waitLimit.unref()
    if (child.listenerCount('error') === 0) {
      child.once('error', () => {
        void this.handleSpawnError()
      })
    }
    child.once('exit', () => {
      if (!this.isSettled && !this.errorOrExitCounted) {
        this.errorOrExitCounted = true
        this.state.failedWaitingBashes++
      }
      this.settle()
      this.removeHandOverFiles()
    })
  }

  async handleSpawnError(): Promise<void> {
    if (!this.isSettled && !this.errorOrExitCounted) {
      this.errorOrExitCounted = true
      this.state.failedWaitingBashes++
    }
    await this.discard('ended_early')
  }

  get startingMarkPath(): string {
    return this.handOverFile.path + BASH_STARTING_MARK_SUFFIX
  }

  isAlive(): boolean {
    return (
      this.child.pid !== undefined &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    )
  }

  hasWaitedTooLong(now: () => number = Date.now): boolean {
    return (
      now() - this.startedAt >= WAITING_BASH_MAX_AGE_MS || this.hitWaitLimit
    )
  }

  isWaiting(now: () => number = Date.now): boolean {
    return !this.isSettled && this.isAlive() && !this.hasWaitedTooLong(now)
  }

  isIn(cwd: string): boolean {
    return cwd === this.launch.cwd
  }

  stopWaitLimit(): void {
    clearTimeout(this.waitLimit)
  }

  hasOutlastedACommand(): boolean {
    return this.commandsEndedAtStart !== this.state.commandsEnded
  }

  async isReady(signal?: AbortSignal): Promise<boolean> {
    const readyTimeoutMs = computeWaitingBashReadyTimeoutMs(this.state)
    while (!this.isSettled && this.isAlive() && signal?.aborted !== true) {
      const markExists = await access(this.startingMarkPath).then(
        () => true,
        () => false,
      )
      if (!markExists) {
        if (!this.startupDurationRecorded) {
          this.startupDurationRecorded = true
          recordWindowsGitBashStartupDuration(Date.now() - this.startedAt)
        }
        return access(this.handOverFile.path).then(
          () => true,
          () => false,
        )
      }
      if (Date.now() - this.startedAt > readyTimeoutMs) {
        return false
      }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return false
  }

  fits(launch: WaitingBashLaunch, script: string): boolean {
    if (!this.isAlive() || this.hasOutlastedACommand()) {
      void this.discard('unused')
      return false
    }
    const ok =
      waitingBashLaunchesMatch(launch, this.launch) && !script.includes('\x00')
    if (!ok) {
      this.state.unfitWaitingBashes++
      void this.discard('unfit')
    }
    return ok
  }

  handOver(
    env: Record<string, string | undefined>,
    script: string,
  ): ChildProcess {
    if (
      this.isSettled ||
      !this.isAlive() ||
      normalizeWaitingBashEnv(env) !== normalizeWaitingBashEnv(this.launch.env)
    ) {
      throw new Error(
        "This command didn't run. Its Git Bash shell ended, or its environment changed, as it was starting. Run it again.",
      )
    }
    const sig = computeBashHandOverHmac(this.handOverFile.key, script)
    const tmpPath = `${this.handOverFile.path}.tmp`
    try {
      // Close the placeholder fd before atomic temp+rename so Windows allows
      // replacing the destination file and the waiting shell never observes a
      // partially written handover file.
      if (this.isHandOverFileOpen) {
        this.isHandOverFileOpen = false
        try {
          // eslint-disable-next-line custom-rules/no-sync-fs -- close handover fd before atomic rename
          closeSync(this.handOverFile.fd)
        } catch {
          // ignore close errors
        }
      }
      // eslint-disable-next-line custom-rules/no-sync-fs -- atomic temp+rename handover write
      writeFileSync(tmpPath, `${sig}\n${script}`, { mode: 0o600 })
      // eslint-disable-next-line custom-rules/no-sync-fs -- atomic rename onto handover path
      renameSync(tmpPath, this.handOverFile.path)
    } catch (err) {
      void unlink(tmpPath).catch(() => {})
      logForDebugging(`The hand-over to a waiting Git Bash failed: ${err}`)
      this.wipeHandOverFile()
      this.state.failedWaitingBashes = MAX_FAILED_WAITING_BASHES
      void this.discard('ended_early')
      throw new Error(
        "This command couldn't be handed to Git Bash, and the shell was ended. Check whether the command had begun, then run it again.",
      )
    }
    this.state.failedWaitingBashes = 0
    const cleanupTimer = setTimeout(
      () => this.removeHandOverFiles(),
      WAITING_BASH_HANDOVER_CLEANUP_DELAY_MS,
    )
    cleanupTimer.unref()
    this.settle()
    return this.child
  }

  async discard(_reason: WaitingBashDiscardReason): Promise<void> {
    if (this.isSettled) return
    this.settle()
    if (this.isAlive()) {
      try {
        this.child.kill()
      } catch {
        // ignore kill errors
      }
    }
    this.removeHandOverFiles()
    await unlink(this.outputPath).catch(() => {})
  }

  private settle(): void {
    if (this.isSettled) return
    this.isSettled = true
    clearTimeout(this.waitLimit)
    this.unregisterCleanup()
    const idx = this.state.waitingBashes.indexOf(this)
    if (idx !== -1) {
      this.state.waitingBashes.splice(idx, 1)
    }
  }

  private removeHandOverFiles(): void {
    this.wipeHandOverFile()
    for (const p of [
      this.handOverFile.path,
      `${this.handOverFile.path}.tmp`,
      this.startingMarkPath,
    ]) {
      void unlink(p).catch(() => {})
    }
  }

  private wipeHandOverFile(): void {
    if (!this.isHandOverFileOpen) return
    this.isHandOverFileOpen = false
    try {
      // eslint-disable-next-line custom-rules/no-sync-fs -- scrub handover fd on teardown
      ftruncateSync(this.handOverFile.fd, 0)
    } catch {
      // ignore
    }
    try {
      // eslint-disable-next-line custom-rules/no-sync-fs -- close handover fd on teardown
      closeSync(this.handOverFile.fd)
    } catch {
      // ignore
    }
  }
}

export function recordBashCommandLaunch(launch: WaitingBashLaunch): void {
  const state = getBashHeadStartState()
  const prev = state.lastBashLaunch
  if (prev !== undefined && waitingBashLaunchesMatch(prev, launch)) {
    state.unfitWaitingBashes = 0
  }
  state.lastBashLaunch = launch
}

export function markBashCommandEnded(): void {
  getBashHeadStartState().commandsEnded++
}

export type StartWaitingBashOptions = {
  taskId: string
  outputPath: string
  sandboxEnabled: boolean
  platform?: ReturnType<typeof getPlatform> | NodeJS.Platform
  env?: NodeJS.ProcessEnv
  initialLaunch?: WaitingBashLaunch
}

/**
 * Official 2.1.348 (#494) `shell_bash_head_start`: pre-warm a waiting Git Bash
 * process on Windows so subsequent commands (especially on slow PCs where Git
 * Bash takes >10s to start) skip cold startup latency.
 */
export async function startWaitingBash(
  opts: StartWaitingBashOptions,
): Promise<boolean> {
  const state = getBashHeadStartState()
  state.isBashHeadStartAsked = true
  if (
    !isWindowsBashHeadStartEnabled({
      platform: opts.platform,
      env: opts.env,
      sandboxEnabled: opts.sandboxEnabled,
    })
  ) {
    return false
  }
  if (opts.initialLaunch !== undefined && state.lastBashLaunch === undefined) {
    state.lastBashLaunch = opts.initialLaunch
  }
  const launch = state.lastBashLaunch
  const activeWaiting = state.waitingBashes.some(w => w.isWaiting())
  if (
    launch === undefined ||
    state.startingBashes > 0 ||
    activeWaiting ||
    state.unfitWaitingBashes >= MAX_UNFIT_WAITING_BASHES ||
    state.failedWaitingBashes >= MAX_FAILED_WAITING_BASHES
  ) {
    return false
  }
  state.startingBashes++
  let outputHandle: Awaited<ReturnType<typeof open>> | undefined
  let handOverPath: string | undefined
  let handOverFd: number | undefined
  try {
    for (const stale of [...state.waitingBashes]) {
      await stale.discard('unused')
    }
    outputHandle = await open(opts.outputPath, 'wx')
    handOverPath = nativeJoin(
      osTmpdir(),
      `claude-bash-handover-${randomUUID()}`,
    )
    const key = randomBytes(32).toString('hex')
    // eslint-disable-next-line custom-rules/no-sync-fs -- exclusive handover file creation
    handOverFd = openSync(handOverPath, 'wx')
    // eslint-disable-next-line custom-rules/no-sync-fs -- create starting sentinel
    writeFileSync(handOverPath + BASH_STARTING_MARK_SUFFIX, '', { flag: 'wx' })

    const { env: cleanEnv, sshAskpassNote } = sanitizeEnvForWarmWindowsGitBash(
      launch.env,
    )
    const posixHandoverPath = windowsPathToPosixPath(handOverPath)
    const spawnEnv: NodeJS.ProcessEnv = {
      ...cleanEnv,
      [BASH_HANDOVER_PATH_ENV]: posixHandoverPath,
      [BASH_HANDOVER_KEY_ENV]: key,
    }
    const bootstrapScript = buildWaitingBashBootstrapScript()
    const child = spawn(launch.bashPath, ['-c', bootstrapScript], {
      cwd: launch.cwd,
      env: spawnEnv,
      stdio: ['ignore', outputHandle.fd, outputHandle.fd],
      detached: false,
      windowsHide: true,
    })
    let waiting: WaitingBash | undefined
    child.once('error', err => {
      logForDebugging(`Waiting Git Bash process error: ${err}`)
      if (waiting !== undefined) {
        void waiting.handleSpawnError()
      } else {
        state.failedWaitingBashes++
      }
    })
    void outputHandle.close().catch(() => {})
    outputHandle = undefined
    waiting = new WaitingBash(
      opts.taskId,
      opts.outputPath,
      { path: handOverPath, key, fd: handOverFd },
      launch,
      child,
      state,
      sshAskpassNote,
    )
    state.waitingBashes.push(waiting)
    handOverFd = undefined
    handOverPath = undefined
    return true
  } catch (err) {
    state.failedWaitingBashes++
    logForDebugging(`A Git Bash process could not be started ahead: ${err}`)
    return false
  } finally {
    state.startingBashes = Math.max(0, state.startingBashes - 1)
    if (outputHandle !== undefined) {
      await outputHandle.close().catch(() => {})
      await unlink(opts.outputPath).catch(() => {})
    }
    if (handOverFd !== undefined) {
      try {
        // eslint-disable-next-line custom-rules/no-sync-fs -- cleanup on error
        closeSync(handOverFd)
      } catch {
        // ignore
      }
    }
    if (handOverPath !== undefined) {
      await unlink(handOverPath).catch(() => {})
      await unlink(handOverPath + BASH_STARTING_MARK_SUFFIX).catch(() => {})
    }
  }
}

export async function takeWaitingBash(
  cwd: string,
  signal?: AbortSignal,
): Promise<WaitingBash | undefined> {
  const state = getBashHeadStartState()
  const idx = state.waitingBashes.findIndex(w => w.isIn(cwd))
  if (idx === -1) return undefined
  const [waiting] = state.waitingBashes.splice(idx, 1)
  if (waiting === undefined) return undefined
  waiting.stopWaitLimit()
  if (waiting.hasWaitedTooLong() || waiting.hasOutlastedACommand()) {
    await waiting.discard('unused')
    return undefined
  }
  if (await waiting.isReady(signal)) {
    return waiting
  }
  if (!signal?.aborted && waiting.isAlive()) {
    state.failedWaitingBashes = MAX_FAILED_WAITING_BASHES
  }
  await waiting.discard(signal?.aborted ? 'unused' : 'ended_early')
  return undefined
}

export function getWaitingBashState(): Readonly<BashHeadStartState> {
  return getBashHeadStartState()
}

export async function resetWaitingBashForTesting(): Promise<void> {
  const state = getBashHeadStartState()
  const existing = [...state.waitingBashes]
  state.waitingBashes.length = 0
  for (const w of existing) {
    await w.discard('unused')
  }
  state.isBashHeadStartAsked = false
  state.lastBashLaunch = undefined
  state.startingBashes = 0
  state.unfitWaitingBashes = 0
  state.failedWaitingBashes = 0
  state.commandsEnded = 0
  state.lastStartupDurationMs = null
  state.isSlowGitBashDetected = false
}

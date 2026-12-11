import { access } from 'fs/promises'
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
import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import { getPlatform } from '../platform.js'
import { getSessionEnvironmentScript } from '../sessionEnvironment.js'
import { getSessionEnvVars } from '../sessionEnvVars.js'
import {
  ensureSocketInitialized,
  getClaudeTmuxEnv,
  hasTmuxToolBeenUsed,
} from '../tmuxSocket.js'
import { getShellOptionHardeningCommand } from '../Shell.js'
import { windowsPathToPosixPath } from '../windowsPaths.js'
import type { ShellProvider } from './shellProvider.js'
import {
  buildWindowsGitBashPwdTrackingCommand,
  fitsWindowsBashArgvBudget,
  isWindowsBashCommandSplitDefaultOn,
  wrapEvalForWindowsGitBashCwdTracking,
} from './windowsBashCommandSplit.js'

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
  options?: { skipSnapshot?: boolean; pluginBinPaths?: string[] },
): Promise<ShellProvider> {
  let currentSandboxTmpDir: string | undefined
  const snapshotPromise: Promise<string | undefined> = options?.skipSnapshot
    ? Promise.resolve(undefined)
    : createAndSaveSnapshot(shellPath, options?.pluginBinPaths).catch(error => {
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
      let shellPrefixApply: string | null =
        process.env.CLAUDE_CODE_SHELL_PREFIX || null
      try {
        const { resolveShellPrefix } =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require('../residualFinalEnvGates.js') as typeof import('../residualFinalEnvGates.js')
        shellPrefixApply = resolveShellPrefix()
      } catch {
        // keep raw env fallback
      }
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

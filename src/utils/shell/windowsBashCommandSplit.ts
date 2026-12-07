/**
 * Official 2.1.335 (#13, #68, #73), 2.1.336 (#219), 2.1.337 (#335)
 * `chunk-4emvr1d8.js@279000-281200` & `chunk-872997pb.js@5950283`:
 * Windows Git Bash long-command splitter (`Td`, `DCd`, `$Cd`, `UCd`, `BCd`,
 * `IDa`, `PDa`, `NCd`, `gFn`, `FCd`) honoring `disableWindowsBashCommandSplit`,
 * working-folder `{ ...; }` grouping (`#73`), and Git Bash syntax prompt hint.
 */

import { createHash } from 'crypto'
import { stat } from 'fs/promises'
import { basename } from 'path'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { getPlatform } from '../platform.js'
import { getSettingsForSource } from '../settings/settings.js'

export const WINDOWS_BASH_SPLIT_FLAG = 'tengu_mossy_melody'
export const WINDOWS_BASH_CWD_GROUP_FLAG = 'bot_protected_tengu_dapper_beacon'
export const WINDOWS_BASH_OVERLENGTH_FLAG = 'tengu_merry_orbit'

/** Official `pE = 8000` (single Windows argv element limit before MSYS truncation). */
export const WINDOWS_BASH_SINGLE_ARG_LIMIT = 8000
/** Official `u$ = 32000` (total Windows CreateProcess command-line budget). */
export const WINDOWS_BASH_TOTAL_ARGV_LIMIT = 32000
/** Official `lE = 7000` (per-piece budget when splitting across argv elements). */
export const WINDOWS_BASH_PIECE_LIMIT = 7000
/** Official `m$ = 300` (setup overhead margin). */
export const WINDOWS_BASH_SETUP_MARGIN = 300
/** Official `Qet = "__CLAUDE_CC_COMMAND_TEXT"`. */
export const WINDOWS_BASH_SPLIT_VAR = '__CLAUDE_CC_COMMAND_TEXT'

export const WINDOWS_GIT_BASH_PROMPT_HINT =
  "Runs Git Bash, and so does $. Use Unix shell syntax, not PowerShell's or cmd.exe's."

const CHECKSUM_MISMATCH_MSG =
  'Claude Code internal error: split Bash command failed integrity check.'

export type WindowsBashSplitRefusalReason =
  | 'shell_prefix'
  | 'credential_scrub'
  | 'startup_files'
  | 'too_long'

function countChar(text: string, ch: string): number {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ch) count++
  }
  return count
}

/**
 * Official `f$(e)` + `Td(e, o = 8000)`:
 * True when `e` fits inside a single Windows MSYS/Git Bash argv element after
 * accounting for quote and backslash escaping overhead.
 */
export function fitsWindowsBashSingleArg(
  text: string,
  limit: number = WINDOWS_BASH_SINGLE_ARG_LIMIT,
): boolean {
  return (
    Buffer.byteLength(text, 'utf8') +
      countChar(text, '"') +
      countChar(text, '\\') <=
    limit
  )
}

/**
 * Official `FCd(e)`: fits within `pE - m$` (`7700`) leaving room for setup.
 */
export function fitsWindowsBashSetupMargin(text: string): boolean {
  return fitsWindowsBashSingleArg(
    text,
    WINDOWS_BASH_SINGLE_ARG_LIMIT - WINDOWS_BASH_SETUP_MARGIN,
  )
}

/**
 * Official 2.1.337 (#219, #335) `ODa()`:
 * Default ON across Pro/Max, Team, Enterprise, API keys, Bedrock, Vertex,
 * Foundry, gateway sign-ins, and with telemetry/GrowthBook disabled.
 */
export function isWindowsBashCommandSplitDefaultOn(): boolean {
  return true
}

function getShellBaseName(shellPath: string): string {
  const normalized = shellPath.replace(/\\/g, '/')
  const base = basename(normalized).toLowerCase()
  return base.endsWith('.exe') ? base.slice(0, -4) : base
}

/**
 * Official `DCd(cmd, shell)` (`chunk-4emvr1d8.js@279355`):
 * Decides whether a Windows Git Bash command exceeds single-arg safety and
 * should be split across argv pieces unless `disableWindowsBashCommandSplit`
 * is set to `true` in managed `policySettings`.
 */
export function shouldSplitWindowsBashCommand(
  commandString: string,
  shellPath: string,
  opts?: {
    platform?: string
    disableWindowsBashCommandSplit?: boolean
    flagEnabled?: boolean
  },
): boolean {
  const platform = opts?.platform ?? getPlatform()
  if (platform !== 'windows') return false
  if (getShellBaseName(shellPath) !== 'bash') return false
  if (fitsWindowsBashSingleArg(commandString)) return false
  const disabledByPolicy =
    opts?.disableWindowsBashCommandSplit ??
    getSettingsForSource('policySettings')?.disableWindowsBashCommandSplit ===
      true
  if (disabledByPolicy) return false
  const enabled =
    opts?.flagEnabled ??
    getFeatureValue_CACHED_MAY_BE_STALE(
      WINDOWS_BASH_SPLIT_FLAG,
      isWindowsBashCommandSplitDefaultOn(),
    )
  return enabled === true
}

const SAVE_SCRIPT_ADVICE =
  'Save it as a script file outside /tmp, with the Write tool for example, then run that file with a short command.'
const BREAK_SHORT_ADVICE = 'Break it into shorter commands.'

const REFUSAL_REASON_COPY: Record<WindowsBashSplitRefusalReason, string> = {
  shell_prefix: `it cannot be sent in pieces because the user's set-up wraps each command. ${BREAK_SHORT_ADVICE}`,
  credential_scrub: `a command that comes from another computer cannot be sent in pieces. ${BREAK_SHORT_ADVICE}`,
  startup_files: `it cannot be sent in pieces while the shell reads a start-up file first (a login profile or a BASH_ENV script). ${SAVE_SCRIPT_ADVICE}`,
  too_long: `it does not fit when sent in pieces either. ${SAVE_SCRIPT_ADVICE}`,
}

/**
 * Official `NCd(reason, setupTooLong)` (`chunk-4emvr1d8.js@279900`):
 * Explicit refusal message when a long Windows Bash command cannot be split.
 */
export function formatWindowsBashTooLongRefusal(
  reason: WindowsBashSplitRefusalReason,
  setupTooLong = false,
): string {
  if (!setupTooLong) {
    return `Claude Code did not run this command: it is too long to hand to the shell on Windows in one piece, and ${REFUSAL_REASON_COPY[reason]}`
  }
  if (reason === 'credential_scrub') {
    return 'Claude Code did not run this command: before a command that comes from another computer, it runs a step that clears credentials, and that step alone is too long for the shell on Windows. A shorter command will not help.'
  }
  return 'Claude Code did not run this command: the set-up that it runs before each command takes up nearly all that the shell on Windows accepts. A shorter command will not help. The user needs to shorten that set-up, such as the text that hooks write to CLAUDE_ENV_FILE.'
}

/**
 * Official `gFn(script, pieces)` (`chunk-4emvr1d8.js@280200`):
 * Verify script fits single arg and total escaped argv fits under `32000`.
 */
export function fitsWindowsBashArgvBudget(
  script: string,
  pieces: readonly string[],
): boolean {
  if (!fitsWindowsBashSingleArg(script)) return false
  let total = 0
  for (const arg of [script, ...pieces]) {
    total += arg.length + 3
    for (const match of arg.matchAll(/\\*"/g)) {
      total += match[0].length
    }
  }
  return total <= WINDOWS_BASH_TOTAL_ARGV_LIMIT
}

/**
 * Official 2.1.337 (#13 `han(e)` in `chunk-4emvr1d8.js@280808`):
 * Returns true when a Windows Bash command exceeds the single-arg / argv
 * safety budget (`!fitsWindowsBashArgvBudget(commandString, [])`) and the
 * `tengu_merry_orbit` (`WINDOWS_BASH_OVERLENGTH_FLAG`) guard is active.
 */
export function isWindowsBashCommandOverlength(
  commandString: string,
  opts?: { platform?: string; flagEnabled?: boolean },
): boolean {
  const platform = opts?.platform ?? getPlatform()
  if (platform !== 'windows') return false
  if (fitsWindowsBashArgvBudget(commandString, [])) return false
  const enabled =
    opts?.flagEnabled ??
    getFeatureValue_CACHED_MAY_BE_STALE(WINDOWS_BASH_OVERLENGTH_FLAG, true)
  return enabled === true
}

/** Official `uE(piece)`: pad with spaces & double non-quote-adjacent backslashes for MSYS2. */
function encodeWindowsBashPiece(piece: string): string {
  return ` ${piece.replace(/\\+"?/g, m => (m.endsWith('"') ? m : m + m.slice(1)))} `
}

function findLastBoundary(
  re: RegExp,
  text: string,
  start: number,
  end: number,
): number | undefined {
  let last: number | undefined
  for (const match of text.slice(start, end + 1).matchAll(re)) {
    if (match.index === undefined) continue
    const pos = start + match.index + match[0].length
    if (pos <= end) last = pos
  }
  return last
}

/**
 * Official `$Cd(cmd)` (`chunk-4emvr1d8.js@280500`):
 * Binary-splits `cmd` into MSYS2-safe argv pieces (prefixed with `/usr/bin/bash`
 * as `$0`) each fitting within `WINDOWS_BASH_PIECE_LIMIT` (`7000`).
 */
export function splitWindowsBashCommandPieces(command: string): string[] {
  const argv: string[] = ['/usr/bin/bash']
  let start = 0
  while (start < command.length) {
    let lo = start + 1
    let hi = Math.min(start + WINDOWS_BASH_PIECE_LIMIT, command.length + 1)
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2)
      if (
        fitsWindowsBashSingleArg(
          encodeWindowsBashPiece(command.slice(start, mid)),
          WINDOWS_BASH_PIECE_LIMIT,
        )
      ) {
        lo = mid
      } else {
        hi = mid
      }
    }
    if (lo < command.length) {
      const ch = command.charCodeAt(lo - 1)
      const boundary =
        findLastBoundary(/\n/g, command, start, lo) ??
        findLastBoundary(/;|&&|\|\|?/g, command, start, lo) ??
        findLastBoundary(/\s/g, command, start, lo)
      if (boundary !== undefined && boundary > start) {
        lo = boundary
      } else if (ch >= 0xd800 && ch <= 0xdbff && lo - 1 > start) {
        lo = lo - 1
      }
    }
    argv.push(encodeWindowsBashPiece(command.slice(start, lo)))
    start = lo
  }
  return argv
}

/** Official `IDa()`: ensure `__CLAUDE_CC_COMMAND_TEXT` is unexported. */
export function buildWindowsBashUnsetExportStep(): string {
  return `{ \\builtin typeset +x '${WINDOWS_BASH_SPLIT_VAR}' 2>/dev/null || \\builtin true; }`
}

/** Official `UCd()`: reassemble `"$@"` padded pieces into `__CLAUDE_CC_COMMAND_TEXT`. */
export function buildWindowsBashReassembleStep(): string {
  const pieceVar = `${WINDOWS_BASH_SPLIT_VAR}_PIECE`
  return `{ ${WINDOWS_BASH_SPLIT_VAR}=; for ${pieceVar} in "$@"; do ${pieceVar}=\${${pieceVar}# }; ${WINDOWS_BASH_SPLIT_VAR}+=\${${pieceVar}% }; done; \\builtin unset -v '${pieceVar}'; \\builtin set --; }`
}

/** Official `BCd(cmd)`: verify SHA-256 of reassembled command via `/usr/bin/sha256sum`. */
export function buildWindowsBashSha256CheckStep(command: string): string {
  const sumVar = `${WINDOWS_BASH_SPLIT_VAR}_SUM`
  const digest = createHash('sha256').update(command, 'utf8').digest('hex')
  return `{ ${sumVar}=$(\\builtin printf %s "$${WINDOWS_BASH_SPLIT_VAR}" | \\builtin command '/usr/bin/sha256sum'); \\builtin [ "\${${sumVar}%% *}" = ${digest} ] || { \\builtin echo '${CHECKSUM_MISMATCH_MSG}' >&2; \\builtin exit 126; }; \\builtin unset -v '${sumVar}'; }`
}

/** Official `PDa()`: verify variable is non-empty, unset it, and `eval` the reassembled text. */
export function buildWindowsBashEvalStep(): string {
  return `{ \\builtin [ -n "\${${WINDOWS_BASH_SPLIT_VAR}:+1}" ] || { \\builtin echo '${CHECKSUM_MISMATCH_MSG}' >&2; \\builtin exit 126; }; } && 'eval' "\\builtin 'unset' -v '${WINDOWS_BASH_SPLIT_VAR}'; 'eval' $${WINDOWS_BASH_SPLIT_VAR}"`
}

export type WindowsBashSplitPlan =
  | {
      kind: 'split'
      script: string
      argvPieces: string[]
    }
  | {
      kind: 'refused'
      reason: WindowsBashSplitRefusalReason
      message: string
    }

/**
 * Assemble a complete split-command invocation plan or structured refusal.
 */
export function planWindowsBashCommandSplit(opts: {
  quotedCommand: string
  preludeParts: readonly string[]
  cwdTrackingPart: string
  hasShellPrefix?: boolean
  scrubCredentialEnv?: boolean
  hasStartupFiles?: boolean
}): WindowsBashSplitPlan {
  const setupLine = [...opts.preludeParts, opts.cwdTrackingPart].join(' && ')
  const setUpFillsWindowsLine = !fitsWindowsBashSetupMargin(setupLine)
  if (opts.hasShellPrefix) {
    return {
      kind: 'refused',
      reason: 'shell_prefix',
      message: formatWindowsBashTooLongRefusal(
        'shell_prefix',
        setUpFillsWindowsLine,
      ),
    }
  }
  if (opts.scrubCredentialEnv) {
    return {
      kind: 'refused',
      reason: 'credential_scrub',
      message: formatWindowsBashTooLongRefusal(
        'credential_scrub',
        setUpFillsWindowsLine,
      ),
    }
  }
  if (opts.hasStartupFiles) {
    return {
      kind: 'refused',
      reason: 'startup_files',
      message: formatWindowsBashTooLongRefusal(
        'startup_files',
        setUpFillsWindowsLine,
      ),
    }
  }
  const script = [
    buildWindowsBashUnsetExportStep(),
    buildWindowsBashReassembleStep(),
    ...opts.preludeParts,
    buildWindowsBashSha256CheckStep(opts.quotedCommand),
    buildWindowsBashEvalStep(),
    opts.cwdTrackingPart,
  ].join(' && ')
  const argvPieces = splitWindowsBashCommandPieces(opts.quotedCommand)
  if (!fitsWindowsBashArgvBudget(script, argvPieces)) {
    return {
      kind: 'refused',
      reason: 'too_long',
      message: formatWindowsBashTooLongRefusal(
        'too_long',
        setUpFillsWindowsLine,
      ),
    }
  }
  return { kind: 'split', script, argvPieces }
}

/**
 * Official 2.1.335 (#73 `chunk-872997pb.js@5950283`):
 * Group eval command in `{ ${cmd}; }` on Windows Git Bash so working-folder
 * tracking (`pwd -P >| ...`) still executes reliably across compound commands.
 */
export function wrapEvalForWindowsGitBashCwdTracking(
  evalPart: string,
  isWindows: boolean = getPlatform() === 'windows',
  flagEnabled: boolean = getFeatureValue_CACHED_MAY_BE_STALE(
    WINDOWS_BASH_CWD_GROUP_FLAG,
    true,
  ),
): string {
  return isWindows && flagEnabled ? `{ ${evalPart}; }` : evalPart
}

/**
 * Official 2.1.337 (#219 `iHo` in `chunk-872997pb.js@4612131`):
 * Git Bash `/tmp/...` & `/c/...` path-conversion guidance injected into the
 * Bash tool prompt on Windows when `isWindowsBashCommandSplitDefaultOn()` (`p0()`) is enabled.
 */
export function getWindowsGitBashPathHintLines(opts?: {
  platform?: NodeJS.Platform
  flagEnabled?: boolean
  readToolName?: string
  writeToolName?: string
}): string[] {
  const platform = opts?.platform ?? process.platform
  const flagEnabled =
    opts?.flagEnabled ??
    getFeatureValue_CACHED_MAY_BE_STALE(
      WINDOWS_BASH_SPLIT_FLAG,
      isWindowsBashCommandSplitDefaultOn(),
    )
  if (platform !== 'win32' || flagEnabled !== true) return []
  const readTool = opts?.readToolName ?? 'Read'
  const writeTool = opts?.writeToolName ?? 'Write'
  return [
    '',
    `Git Bash converts \`/tmp/...\` and \`/c/...\` paths for Windows programs such as python and node only in arguments and environment variables, not inside a script, a heredoc or inline code, even where \`$HOME\` or \`$(pwd)\` put them there. Inside code, use a relative path or a drive path such as \`C:/...\`, or pass the path as an argument. \`/tmp\` is usually not \`C:/tmp\`. Do not give \`/tmp/...\` paths to ${readTool} or ${writeTool}, which look for them on the current drive.`,
  ]
}

/**
 * Official 2.1.337 (#219 `X3i` / `Q3i` / `Oer` in `chunk-872997pb.js@6008199-6009301`):
 * Diagnostic hints appended to failed Bash command results for silent failures,
 * missing exit status, GNU `timeout` exit 124, and Windows Git Bash path errors.
 */
export const BASH_FAILURE_DIAGNOSTIC_HINTS = {
  no_output: '(Bash returned no output)',
  no_exit_status:
    "(Bash returned no output. The shell could not start, or was ended from outside. The exit code above is not the command's own.)",
  exit_124:
    '(Bash returned no output. A program that `timeout` stops can lose what it has printed but not yet written out. `python -u` writes at once.)',
  windows_path:
    '[If a Windows program such as python, node or R printed this: it cannot find a Git Bash path (/tmp/... or /c/...) that is written inside code. Pass the path as an argument, which Git Bash converts. /c/x can also be written C:/x, but /tmp is usually not C:/tmp.]',
} as const

export type BashFailureDiagnosticKind =
  keyof typeof BASH_FAILURE_DIAGNOSTIC_HINTS

const WINDOWS_PATH_ERROR_RE =
  /\b(?:FileNotFoundError: \[|cannot open file )[^\n]{0,200}?['"][\\/]{1,2}(?:tmp|[a-zA-Z])[\\/]|\b(?:ENOENT: no such file or directory, \w+|Cannot find module) '(?:\/(?:tmp|[a-zA-Z])\/|[A-Za-z]:\\{1,2}(?:tmp|[cde])\\)/

export function getBashFailureDiagnosticHint(
  output: string,
  opts: {
    code: number
    noExitStatus?: boolean
    platform?: string
    flagEnabled?: boolean
  },
): string | undefined {
  let kind: BashFailureDiagnosticKind
  if (output.trim() === '') {
    kind = opts.noExitStatus
      ? 'no_exit_status'
      : opts.code === 124
        ? 'exit_124'
        : 'no_output'
  } else if (
    (opts.platform ?? getPlatform()) === 'windows' &&
    WINDOWS_PATH_ERROR_RE.test(output)
  ) {
    kind = 'windows_path'
  } else {
    return undefined
  }
  const enabled =
    opts.flagEnabled ??
    getFeatureValue_CACHED_MAY_BE_STALE(
      WINDOWS_BASH_SPLIT_FLAG,
      isWindowsBashCommandSplitDefaultOn(),
    )
  return enabled === true ? BASH_FAILURE_DIAGNOSTIC_HINTS[kind] : undefined
}

/**
 * Official 2.1.337 (#219 `chunk-872997pb.js@5950746`):
 * On Windows Git Bash, emit `pwd -PW` (native Windows physical path) with safe
 * fallback to `pwd -P` when `$PWD` looks like a root/UNC path or `pwd -PW` fails.
 */
export function buildWindowsGitBashPwdTrackingCommand(
  quotedCwdFilePath: string,
): string {
  const basePwd = `pwd -P >| ${quotedCwdFilePath}`
  return `{ case \${PWD-} in /?|/?/*|//*) false;; esac && pwd -PW 2>/dev/null >| ${quotedCwdFilePath} || ${basePwd}; }`
}

/**
 * Official 2.1.337 (#219 `$3i` / `WFt` in `chunk-872997pb.js@6002671`):
 * Compare two paths via `stat(..., { bigint: true })` `(dev, ino)` so drive-letter
 * casing differences or Windows directory junctions pointing to the exact same
 * directory do not trigger spurious working-directory changes.
 */
export async function areSameInodeDirectories(
  pathA: string,
  pathB: string,
  statFn: (
    p: string,
    opts: { bigint: true },
  ) => Promise<{ dev: bigint; ino: bigint }> = stat,
): Promise<boolean> {
  const [statA, statB] = await Promise.all([
    statFn(pathA, { bigint: true }).catch(() => undefined),
    statFn(pathB, { bigint: true }).catch(() => undefined),
  ])
  if (!statA || !statB) return false
  return statA.ino !== 0n && statA.dev === statB.dev && statA.ino === statB.ino
}

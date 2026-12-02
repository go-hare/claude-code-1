import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { splitCommand_DEPRECATED } from 'src/utils/bash/commands.js'
import { tryParseShellCommand } from 'src/utils/bash/shellQuote.js'
import type { PermissionUpdate } from 'src/utils/permissions/PermissionUpdateSchema.js'
import {
  suggestionForExactCommand as sharedSuggestionForExactCommand,
  suggestionForPrefix as sharedSuggestionForPrefix,
} from 'src/utils/permissions/shellRuleMatching.js'
import { BASH_TOOL_NAME } from '../toolName.js'
import {
  ANT_ONLY_SAFE_ENV_VARS,
  BARE_SHELL_PREFIXES,
  ENV_VAR_ASSIGN_RE,
  SAFE_ENV_VARS,
  TIME_KEYWORD_PREFIX_RE,
  basenameCommand,
  isSafeEnvVarValue,
  stripCommentLines,
  unquoteFirstShellWord,
} from './constantsAndEnv.js'

const splitCommand = splitCommand_DEPRECATED

/**
 * Extract a stable command prefix (command + subcommand) from a raw command string.
 * Skips leading env var assignments only if they are in SAFE_ENV_VARS (or
 * ANT_ONLY_SAFE_ENV_VARS for ant users). Returns null if a non-safe env var is
 * encountered (to fall back to exact match), or if the second token doesn't look
 * like a subcommand (lowercase alphanumeric, e.g., "commit", "run").
 *
 * Examples:
 *   'git commit -m "fix typo"' → 'git commit'
 *   'NODE_ENV=prod npm run build' → 'npm run' (NODE_ENV is safe)
 *   'MY_VAR=val npm run build' → null (MY_VAR is not safe)
 *   'ls -la' → null (flag, not a subcommand)
 *   'cat file.txt' → null (filename, not a subcommand)
 *   'chmod 755 file' → null (number, not a subcommand)
 */
export function getSimpleCommandPrefix(command: string): string | null {
  const tokens = command.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null

  // Skip env var assignments (VAR=value) at the start, but only if they are
  // in SAFE_ENV_VARS (or ANT_ONLY_SAFE_ENV_VARS for ant users). If a non-safe
  // env var is encountered, return null to fall back to exact match. This
  // prevents generating prefix rules like Bash(npm run:*) that can never match
  // at allow-rule check time, because stripSafeWrappers only strips safe vars.
  let i = 0
  while (i < tokens.length && ENV_VAR_ASSIGN_RE.test(tokens[i]!)) {
    const varName = tokens[i]!.split('=')[0]!
    const isAntOnlySafe = ANT_ONLY_SAFE_ENV_VARS.has(varName)
    if (!SAFE_ENV_VARS.has(varName) && !isAntOnlySafe) {
      return null
    }
    i++
  }

  const remaining = tokens.slice(i)
  if (remaining.length < 2) return null
  const subcmd = remaining[1]!
  // Second token must look like a subcommand (e.g., "commit", "run", "compose"),
  // not a flag (-rf), filename (file.txt), path (/tmp), URL, or number (755).
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(subcmd)) return null
  return remaining.slice(0, 2).join(' ')
}

/**
 * UI-only fallback: extract the first word alone when getSimpleCommandPrefix
 * declines. In external builds TREE_SITTER_BASH is off, so the async
 * tree-sitter refinement in BashPermissionRequest never fires — without this,
 * pipes and compounds (`python3 file.py 2>&1 | tail -20`) dump into the
 * editable field verbatim.
 *
 * Deliberately not used by suggestionForExactCommand: a backend-suggested
 * `Bash(rm:*)` is too broad to auto-generate, but as an editable starting
 * point it's what users expect (Slack C07VBSHV7EV/p1772670433193449).
 *
 * Reuses the same SAFE_ENV_VARS gate as getSimpleCommandPrefix — a rule like
 * `Bash(python3:*)` can never match `RUN=/path python3 ...` at check time
 * because stripSafeWrappers won't strip RUN.
 */
export function getFirstWordPrefix(command: string): string | null {
  const tokens = command.trim().split(/\s+/).filter(Boolean)

  let i = 0
  while (i < tokens.length && ENV_VAR_ASSIGN_RE.test(tokens[i]!)) {
    const varName = tokens[i]!.split('=')[0]!
    const isAntOnlySafe = ANT_ONLY_SAFE_ENV_VARS.has(varName)
    if (!SAFE_ENV_VARS.has(varName) && !isAntOnlySafe) {
      return null
    }
    i++
  }

  const cmd = tokens[i]
  if (!cmd) return null
  // Same shape check as the subcommand regex in getSimpleCommandPrefix:
  // rejects paths (./script.sh, /usr/bin/python), flags, numbers, filenames.
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(cmd)) return null
  if (BARE_SHELL_PREFIXES.has(cmd)) return null
  return cmd
}

export function suggestionForExactCommand(command: string): PermissionUpdate[] {
  // Heredoc commands contain multi-line content that changes each invocation,
  // making exact-match rules useless (they'll never match again). Extract a
  // stable prefix before the heredoc operator and suggest a prefix rule instead.
  const heredocPrefix = extractPrefixBeforeHeredoc(command)
  if (heredocPrefix) {
    return sharedSuggestionForPrefix(BASH_TOOL_NAME, heredocPrefix)
  }

  // Multiline commands without heredoc also make poor exact-match rules.
  // Saving the full multiline text can produce patterns containing `:*` in
  // the middle, which fails permission validation and corrupts the settings
  // file. Use the first line as a prefix rule instead.
  if (command.includes('\n')) {
    const firstLine = command.split('\n')[0]!.trim()
    if (firstLine) {
      return sharedSuggestionForPrefix(BASH_TOOL_NAME, firstLine)
    }
  }

  // Single-line commands: extract a 2-word prefix for reusable rules.
  // Without this, exact-match rules are saved that never match future
  // invocations with different arguments.
  const prefix = getSimpleCommandPrefix(command)
  if (prefix) {
    return sharedSuggestionForPrefix(BASH_TOOL_NAME, prefix)
  }

  return sharedSuggestionForExactCommand(BASH_TOOL_NAME, command)
}

/**
 * If the command contains a heredoc (<<), extract the command prefix before it.
 * Returns the first word(s) before the heredoc operator as a stable prefix,
 * or null if the command doesn't contain a heredoc.
 *
 * Examples:
 *   'git commit -m "$(cat <<\'EOF\'\n...\nEOF\n)"' → 'git commit'
 *   'cat <<EOF\nhello\nEOF' → 'cat'
 *   'echo hello' → null (no heredoc)
 */
function extractPrefixBeforeHeredoc(command: string): string | null {
  if (!command.includes('<<')) return null

  const idx = command.indexOf('<<')
  if (idx <= 0) return null

  const before = command.substring(0, idx).trim()
  if (!before) return null

  const prefix = getSimpleCommandPrefix(before)
  if (prefix) return prefix

  // Fallback: skip safe env var assignments and take up to 2 tokens.
  // This preserves flag tokens (e.g., "python3 -c" stays "python3 -c",
  // not just "python3") and skips safe env var prefixes like "NODE_ENV=test".
  // If a non-safe env var is encountered, return null to avoid generating
  // prefix rules that can never match (same rationale as getSimpleCommandPrefix).
  const tokens = before.split(/\s+/).filter(Boolean)
  let i = 0
  while (i < tokens.length && ENV_VAR_ASSIGN_RE.test(tokens[i]!)) {
    const varName = tokens[i]!.split('=')[0]!
    const isAntOnlySafe = ANT_ONLY_SAFE_ENV_VARS.has(varName)
    if (!SAFE_ENV_VARS.has(varName) && !isAntOnlySafe) {
      return null
    }
    i++
  }
  if (i >= tokens.length) return null
  return tokens.slice(i, i + 2).join(' ') || null
}

export function suggestionForPrefix(prefix: string): PermissionUpdate[] {
  return sharedSuggestionForPrefix(BASH_TOOL_NAME, prefix)
}

export function stripSafeWrappers(command: string): string {
  // SECURITY: Use [ \t]+ not \s+ — \s matches \n/\r which are command
  // separators in bash. Matching across a newline would strip the wrapper from
  // one line and leave a different command on the next line for bash to execute.
  //
  // SECURITY: `(?:--[ \t]+)?` consumes the wrapper's own `--` so
  // `nohup -- rm -- -/../foo` strips to `rm -- -/../foo` (not `-- rm ...`
  // which would skip path validation with `--` as an unknown baseCmd).
  const SAFE_WRAPPER_PATTERNS = [
    // timeout: enumerate GNU long flags — no-value (--foreground,
    // --preserve-status, --verbose), value-taking in both =fused and
    // space-separated forms (--kill-after=5, --kill-after 5, --signal=TERM,
    // --signal TERM). Short: -v (no-arg), -k/-s with separate or fused value.
    // SECURITY: flag VALUES use allowlist [A-Za-z0-9_.+-] (signals are
    // TERM/KILL/9, durations are 5/5s/10.5). Previously [^ \t]+ matched
    // $ ( ) ` | ; & — `timeout -k$(id) 10 ls` stripped to `ls`, matched
    // Bash(ls:*), while bash expanded $(id) during word splitting BEFORE
    // timeout ran. Contrast ENV_VAR_PATTERN below which already allowlists.
    /^timeout[ \t]+(?:(?:--(?:foreground|preserve-status|verbose)|--(?:kill-after|signal)=[A-Za-z0-9_.+-]+|--(?:kill-after|signal)[ \t]+[A-Za-z0-9_.+-]+|-v|-[ks][ \t]+[A-Za-z0-9_.+-]+|-[ks][A-Za-z0-9_.+-]+)[ \t]+)*(?:--[ \t]+)?\d+(?:\.\d+)?[smhd]?[ \t]+/,
    /^time[ \t]+(?:--[ \t]+)?/,
    // SECURITY: keep in sync with checkSemantics wrapper-strip (ast.ts
    // ~:1990-2080) AND stripWrappersFromArgv (pathValidation.ts ~:1260).
    // Previously this pattern REQUIRED `-n N`; checkSemantics already handled
    // bare `nice` and legacy `-N`. Asymmetry meant checkSemantics exposed the
    // wrapped command to semantic checks but deny-rule matching and the cd+git
    // gate saw the wrapper name. `nice rm -rf /` with Bash(rm:*) deny became
    // ask instead of deny; `cd evil && nice git status` skipped the bare-repo
    // RCE gate. PR #21503 fixed stripWrappersFromArgv; this was missed.
    // Now matches: `nice cmd`, `nice -n N cmd`, `nice -N cmd` (all forms
    // checkSemantics strips).
    /^nice(?:[ \t]+-n[ \t]+-?\d+|[ \t]+-\d+)?[ \t]+(?:--[ \t]+)?/,
    // stdbuf: fused short flags only (-o0, -eL). checkSemantics handles more
    // (space-separated, long --output=MODE), but we fail-closed on those
    // above so not over-stripping here is safe. Main need: `stdbuf -o0 cmd`.
    /^stdbuf(?:[ \t]+-[ioe][LN0-9]+)+[ \t]+(?:--[ \t]+)?/,
    /^nohup[ \t]+(?:--[ \t]+)?/,
    // Official 2.1.325 #2325 (`DT` @290086000): peel `command`, `builtin`, `noglob`.
    /^command(?:[ \t]+-p+)*(?:[ \t]+--)?[ \t]+(?!-)/,
    /^builtin(?:[ \t]+--)?[ \t]+(?!-)/,
    /^noglob[ \t]+(?!-)/,
  ] as const

  // Pattern for environment variables:
  // ^([A-Za-z_][A-Za-z0-9_]*)  - Variable name (standard identifier)
  // =                           - Equals sign
  // ([A-Za-z0-9_./:-]+)         - Value: alphanumeric + safe punctuation only
  // [ \t]+                      - Required HORIZONTAL whitespace after value
  //
  // SECURITY: Only matches unquoted values with safe characters (no $(), `, $var, ;|&).
  //
  // SECURITY: Trailing whitespace MUST be [ \t]+ (horizontal only), NOT \s+.
  // \s matches \n/\r. If reconstructCommand emits an unquoted newline between
  // `TZ=UTC` and `echo`, \s+ would match across it and strip `TZ=UTC<NL>`,
  // leaving `echo curl evil.com` to match Bash(echo:*). But bash treats the
  // newline as a command separator. Defense-in-depth with needsQuoting fix.
  const ENV_VAR_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)=([A-Za-z0-9_./:-]+)[ \t]+/

  let stripped = command
  let previousStripped = ''

  // Phase 1: Strip leading env vars and comments only.
  // In bash, env var assignments before a command (VAR=val cmd) are genuine
  // shell-level assignments. These are safe to strip for permission matching.
  while (stripped !== previousStripped) {
    previousStripped = stripped
    stripped = stripCommentLines(stripped)

    const envVarMatch = stripped.match(ENV_VAR_PATTERN)
    if (envVarMatch) {
      const varName = envVarMatch[1]!
      const varVal = envVarMatch[2]!
      const isAntOnlySafe = ANT_ONLY_SAFE_ENV_VARS.has(varName)
      if (
        (SAFE_ENV_VARS.has(varName) || isAntOnlySafe) &&
        isSafeEnvVarValue(varName, varVal)
      ) {
        stripped = stripped.replace(ENV_VAR_PATTERN, '')
      }
    }
  }

  // Phase 2: Strip wrapper commands and comments only. Do NOT strip env vars.
  // Wrapper commands (timeout, time, nice, nohup) use execvp to run their
  // arguments, so VAR=val after a wrapper is treated as the COMMAND to execute,
  // not as an env var assignment. Stripping env vars here would create a
  // mismatch between what the parser sees and what actually executes.
  // (HackerOne #3543050)
  stripped = unquoteFirstShellWord(stripCommentLines(stripped))
  previousStripped = ''
  while (stripped !== previousStripped) {
    previousStripped = stripped
    stripped = stripCommentLines(stripped)

    for (const pattern of SAFE_WRAPPER_PATTERNS) {
      stripped = stripped.replace(pattern, '')
    }
    if (stripped !== previousStripped) {
      stripped = unquoteFirstShellWord(stripCommentLines(stripped))
    }
  }

  return stripped.trim()
}

// SECURITY: allowlist for timeout flag VALUES (signals are TERM/KILL/9,
// durations are 5/5s/10.5). Rejects $ ( ) ` | ; & and newlines that
// previously matched via [^ \t]+ — `timeout -k$(id) 10 ls` must NOT strip.
const TIMEOUT_FLAG_VALUE_RE = /^[A-Za-z0-9_.+-]+$/

/**
 * Parse timeout's GNU flags (long + short, fused + space-separated) and
 * return the argv index of the DURATION token, or -1 if flags are unparseable.
 * Enumerates: --foreground/--preserve-status/--verbose (no value),
 * --kill-after/--signal (value, both =fused and space-separated), -v (no
 * value), -k/-s (value, both fused and space-separated).
 *
 * Extracted from stripWrappersFromArgv to keep bashToolHasPermission under
 * Bun's feature() DCE complexity threshold — inlining this breaks
 * feature('BASH_CLASSIFIER') evaluation in classifier tests.
 */
function skipTimeoutFlags(a: readonly string[]): number {
  let i = 1
  while (i < a.length) {
    const arg = a[i]!
    const next = a[i + 1]
    if (
      arg === '--foreground' ||
      arg === '--preserve-status' ||
      arg === '--verbose'
    )
      i++
    else if (/^--(?:kill-after|signal)=[A-Za-z0-9_.+-]+$/.test(arg)) i++
    else if (
      (arg === '--kill-after' || arg === '--signal') &&
      next &&
      TIMEOUT_FLAG_VALUE_RE.test(next)
    )
      i += 2
    else if (arg === '--') {
      i++
      break
    } // end-of-options marker
    else if (arg.startsWith('--')) return -1
    else if (arg === '-v') i++
    else if (
      (arg === '-k' || arg === '-s') &&
      next &&
      TIMEOUT_FLAG_VALUE_RE.test(next)
    )
      i += 2
    else if (/^-[ks][A-Za-z0-9_.+-]+$/.test(arg)) i++
    else if (arg.startsWith('-')) return -1
    else break
  }
  return i
}

/**
 * Argv-level counterpart to stripSafeWrappers. Strips the same wrapper
 * commands (timeout, time, nice, nohup) from AST-derived argv. Env vars
 * are already separated into SimpleCommand.envVars so no env-var stripping.
 *
 * KEEP IN SYNC with SAFE_WRAPPER_PATTERNS above — if you add a wrapper
 * there, add it here too.
 */
/**
 * densable `pu` analog — string tokens for deny-rule argv peel.
 */
export function argvTokensForDeny(command: string): string[] {
  const parsed = tryParseShellCommand(command)
  if (!parsed.success) return []
  return parsed.tokens.filter(
    (t): t is string => typeof t === 'string' && t.length > 0,
  )
}

/**
 * Official 2.1.323 `pSr` / `mSr` / `gSr` / `JVe` (#2020, #2021):
 * Comprehensive wrapper-peeling tables for deny/ask rule matching and
 * attached-wildcard allow checking. Handles `sudo`, `env`, `doas`, `pkexec`,
 * `watch`, `ionice`, `setsid`, `taskset`, `chrt`, `strace`, `ltrace`, `flock`,
 * `script`, `unshare`, `nsenter`, `exec`, `command`, `builtin`, `noglob`,
 * `nocorrect` — including combined short flags (e.g. `sudo -nu root`) when
 * `wide: true`, inline `-S`/`-c` subcommands, and `env`/`sudo` `VAR=val`.
 */
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  env: new Set(['-u', '-C', '--unset', '--chdir']),
  sudo: new Set([
    '-u',
    '-g',
    '-U',
    '-C',
    '-D',
    '-h',
    '-p',
    '-r',
    '-R',
    '-t',
    '-T',
    '--user',
    '--group',
    '--other-user',
    '--close-from',
    '--chdir',
    '--host',
    '--prompt',
    '--role',
    '--chroot',
    '--type',
    '--command-timeout',
    '-a',
    '--auth-type',
  ]),
  doas: new Set(['-a', '-u', '-C']),
  pkexec: new Set(['--user']),
  watch: new Set(['-n', '--interval', '--equexit']),
  ionice: new Set([
    '-c',
    '-n',
    '-p',
    '-P',
    '-u',
    '--class',
    '--classdata',
    '--pid',
    '--pgid',
    '--uid',
  ]),
  setsid: new Set([]),
  taskset: new Set(['-c', '--cpu-list']),
  chrt: new Set([
    '-p',
    '--pid',
    '-T',
    '-P',
    '-D',
    '--sched-runtime',
    '--sched-period',
    '--sched-deadline',
  ]),
  strace: new Set([
    '-e',
    '-o',
    '-p',
    '-s',
    '-E',
    '-P',
    '-S',
    '-a',
    '-b',
    '-I',
    '-u',
    '-X',
    '-O',
    '-U',
    '--output',
    '--trace',
    '--expr',
    '--attach',
    '--string-limit',
    '--env',
    '--trace-path',
    '--columns',
    '--user',
    '--interruptible',
    '--detach-on',
    '--const-print-style',
    '--summary-sort-by',
    '--summary-syscall-overhead',
    '--summary-columns',
  ]),
  ltrace: new Set([
    '-a',
    '-A',
    '-e',
    '-l',
    '-n',
    '-o',
    '-p',
    '-s',
    '-u',
    '-x',
    '-D',
    '-F',
    '--align',
    '--config',
    '--debug',
    '--indent',
    '--library',
    '--output',
    '--string-max',
    '-w',
    '--where',
  ]),
  flock: new Set(['-w', '-E', '--timeout', '--wait', '--conflict-exit-code']),
  script: new Set([
    '-E',
    '-T',
    '-m',
    '-o',
    '-O',
    '-B',
    '-I',
    '--echo',
    '--log-timing',
    '--logging-format',
    '--output-limit',
    '--log-out',
    '--log-io',
    '--log-in',
  ]),
  unshare: new Set([
    '-R',
    '-w',
    '-S',
    '-G',
    '--setuid',
    '--setgid',
    '--root',
    '--wd',
    '--propagation',
    '--setgroups',
    '--monotonic',
    '--boottime',
  ]),
  nsenter: new Set(['-t', '-S', '-G', '--target', '--setuid', '--setgid']),
  exec: new Set(['-a']),
  command: new Set([]),
  builtin: new Set([]),
  noglob: new Set([]),
  nocorrect: new Set([]),
}

const WRAPPER_INLINE_CMD_FLAGS: Readonly<Record<string, ReadonlySet<string>>> =
  {
    env: new Set(['-S', '--split-string']),
    flock: new Set(['-c', '--command']),
    script: new Set(['-c', '--command']),
  }

const WRAPPER_POSITIONAL_PREAMBLE: Readonly<
  Record<string, (tok: string) => boolean>
> = {
  chrt: tok => /^\d+$/.test(tok),
  taskset: tok => /^(?:0x[\da-f]+|\d+)$/i.test(tok),
  flock: () => true,
  script: () => true,
}

const WRAPPER_ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=/

/**
 * Official 2.1.323 `JVe(argv, { wide })` (#2020, #2021):
 * Peels leading env assignments, safe wrappers (`time`/`nohup`/`timeout`/`nice`/`stdbuf`),
 * and privilege/process wrappers (`sudo`, `env`, `doas`, `pkexec`, `strace`, `unshare`, etc.).
 * When `wide: true`, also recognizes combined short flags whose final char takes an
 * argument (e.g. `sudo -nu root`) and `sudo VAR=val`.
 */
export function eutPeelArgv(
  argv: string[],
  options: { wide?: boolean } = {},
): string[] {
  const wide = options.wide === true
  let cur = argv.slice()
  for (let guard = 0; guard < 16; guard++) {
    while (cur[0] !== undefined && WRAPPER_ENV_ASSIGN_RE.test(cur[0])) {
      cur = cur.slice(1)
    }
    cur = stripWrappersFromArgv(cur)
    if (cur[0] === undefined) return cur
    const name = basenameCommand(cur[0])
    const valueFlags = Object.hasOwn(WRAPPER_VALUE_FLAGS, name)
      ? WRAPPER_VALUE_FLAGS[name]
      : undefined
    if (valueFlags === undefined) return cur
    const inlineFlags = Object.hasOwn(WRAPPER_INLINE_CMD_FLAGS, name)
      ? WRAPPER_INLINE_CMD_FLAGS[name]
      : undefined
    const positionalMatcher = Object.hasOwn(WRAPPER_POSITIONAL_PREAMBLE, name)
      ? WRAPPER_POSITIONAL_PREAMBLE[name]
      : undefined

    let idx = 1
    let inlineCmd: string | undefined
    let consumedPositional = false
    while (idx < cur.length) {
      const tok = cur[idx]!
      if (tok === '--') {
        idx++
        if (
          !consumedPositional &&
          positionalMatcher !== undefined &&
          idx + 1 < cur.length &&
          positionalMatcher(cur[idx]!)
        ) {
          consumedPositional = true
          idx++
          continue
        }
        break
      }
      if (inlineFlags !== undefined) {
        if (inlineFlags.has(tok) && cur[idx + 1] !== undefined) {
          const body = cur[idx + 1]!.trim()
          if (body !== '') {
            inlineCmd = body
            break
          }
          idx += 2
          continue
        }
        const eqIdx = tok.indexOf('=')
        if (eqIdx > 0 && inlineFlags.has(tok.slice(0, eqIdx))) {
          const body = tok.slice(eqIdx + 1).trim()
          if (body !== '') {
            inlineCmd = body
            break
          }
          idx++
          continue
        }
        if (
          tok.length > 2 &&
          tok[1] !== '-' &&
          inlineFlags.has(tok.slice(0, 2))
        ) {
          const body = tok.slice(2).trim()
          if (body !== '') {
            inlineCmd = body
            break
          }
          idx++
          continue
        }
      }
      if (
        tok.startsWith('-') &&
        (tok !== '-' || positionalMatcher === undefined)
      ) {
        if (name === 'command' && /^-[pvV]+$/.test(tok) && /[vV]/.test(tok)) {
          return cur
        }
        const takesArg =
          valueFlags.has(tok) ||
          (wide &&
            /^-[A-Za-z]+$/.test(tok) &&
            tok
              .slice(1)
              .split('')
              .findIndex(ch => valueFlags.has(`-${ch}`)) ===
              tok.length - 2)
        idx += takesArg && idx + 1 < cur.length ? 2 : 1
        continue
      }
      if (
        wide
          ? (name === 'env' || (name === 'sudo' && !tok.startsWith('/'))) &&
            tok.includes('=')
          : name === 'env' && WRAPPER_ENV_ASSIGN_RE.test(tok)
      ) {
        idx++
        continue
      }
      if (
        !consumedPositional &&
        positionalMatcher?.(tok) &&
        idx + 1 < cur.length
      ) {
        consumedPositional = true
        idx++
        continue
      }
      break
    }
    if (inlineCmd !== undefined) {
      const reparsed = inlineCmd.trim().split(/\s+/).filter(Boolean)
      if (reparsed.length === 0) return argv.slice()
      cur = reparsed
      continue
    }
    if (idx >= cur.length) return cur
    cur = cur.slice(idx)
  }
  return cur
}

export function stripWrappersFromArgv(argv: string[]): string[] {
  // SECURITY: Consume optional `--` after wrapper options, matching what the
  // wrapper does. Otherwise `['nohup','--','rm','--','-/../foo']` yields `--`
  // as baseCmd and skips path validation. See SAFE_WRAPPER_PATTERNS comment.
  let a = argv
  for (;;) {
    if (a[0] === 'time' || a[0] === 'nohup') {
      a = a.slice(a[1] === '--' ? 2 : 1)
    } else if (a[0] === 'timeout') {
      const i = skipTimeoutFlags(a)
      if (i < 0 || !a[i] || !/^\d+(?:\.\d+)?[smhd]?$/.test(a[i]!)) return a
      a = a.slice(i + 1)
    } else if (a[0] === 'nice') {
      // Match SAFE_WRAPPER_PATTERNS: bare `nice`, `nice -n N`, `nice -N`.
      if (a[1] === '-n' && a[2] && /^-?\d+$/.test(a[2])) {
        a = a.slice(a[3] === '--' ? 4 : 3)
      } else if (a[1] && /^-\d+$/.test(a[1]!)) {
        a = a.slice(a[2] === '--' ? 3 : 2)
      } else {
        a = a.slice(a[1] === '--' ? 2 : 1)
      }
    } else if (a[0] === 'stdbuf' && a[1] && /^-[ioe][LN0-9]+$/.test(a[1]!)) {
      let i = 1
      while (i < a.length && /^-[ioe][LN0-9]+$/.test(a[i]!)) i++
      a = a.slice(a[i] === '--' ? i + 1 : i)
    } else {
      return a
    }
  }
}

/**
 * SEA `fnt` (@290066617) — strip shell keywords/builtins (`command [-p...] [--]`,
 * `builtin [--]`, `noglob`) from tokenized argv.
 */
function stripShellKeywordsFromArgv(argv: string[]): string[] {
  let args = argv.slice()
  for (;;) {
    if (args[0] === 'command') {
      let i = 1
      while (args[i] !== undefined && /^-p+$/.test(args[i]!)) i++
      if (args[i] === '--') i++
      if (i >= args.length || args[i]!.startsWith('-')) return args
      args = args.slice(i)
    } else if (args[0] === 'builtin') {
      const i = args[1] === '--' ? 2 : 1
      if (i >= args.length) return args
      args = args.slice(i)
    } else if (args[0] === 'noglob') {
      if (args.length <= 1) return args
      args = args.slice(1)
    } else {
      return args
    }
  }
}

function tokenizeCommand(command: string): string[] {
  const parsed = tryParseShellCommand(command)
  if (parsed.success) {
    return parsed.tokens.filter((t): t is string => typeof t === 'string')
  }
  return command.trim().split(/\s+/).filter(Boolean)
}

/**
 * SEA `Xmn` (@290179103) — check `predicate` after `stripSafeWrappers`, and if
 * `tengu_wild_octopus` is enabled, also after stripping `time` + `stripFn`.
 */
function matchesNormalizedCommand(
  command: string,
  stripFn: (argv: string[]) => string[],
  predicate: (tokens: string[]) => boolean,
): boolean {
  const stripped = stripSafeWrappers(command)
  const tokens = tokenizeCommand(stripped)
  if (predicate(tokens)) return true
  if (!getFeatureValue_CACHED_MAY_BE_STALE('tengu_wild_octopus', true)) {
    return false
  }
  const afterTime =
    stripped === command
      ? tokens
      : tokenizeCommand(command.replace(TIME_KEYWORD_PREFIX_RE, ''))
  return predicate(stripFn(afterTime))
}

/**
 * Checks if a subcommand is a git command after normalizing away safe wrappers
 * (env vars, timeout, etc.) and shell quotes.
 *
 * SECURITY: Must normalize before matching to prevent bypasses like:
 *   'git' status    — shell quotes hide the command from a naive regex
 *   NO_COLOR=1 git status — env var prefix hides the command
 */
export function isNormalizedGitCommand(command: string): boolean {
  // Fast path: catch the most common case before any parsing
  if (command.startsWith('git ') || command === 'git') {
    return true
  }
  return matchesNormalizedCommand(
    command,
    argv => {
      let i = 0
      while (i < argv.length && ENV_VAR_ASSIGN_RE.test(argv[i]!)) i++
      return stripWrappersFromArgv(argv.slice(i))
    },
    tokens =>
      tokens[0] === 'git' || (tokens[0] === 'xargs' && tokens.includes('git')),
  )
}

/**
 * Checks if a subcommand is a cd command after normalizing away safe wrappers
 * (env vars, timeout, etc.) and shell quotes.
 *
 * SECURITY: Must normalize before matching to prevent bypasses like:
 *   FORCE_COLOR=1 cd sub — env var prefix hides the cd from a naive /^cd / regex
 *   This mirrors isNormalizedGitCommand to ensure symmetric normalization.
 *
 * Also matches pushd/popd/chdir — they change cwd just like cd, so
 *   pushd /tmp/bare-repo && git status
 * must trigger the same cd+git guard. Mirrors PowerShell's
 * DIRECTORY_CHANGE_ALIASES (src/utils/powershell/parser.ts).
 */
export function isNormalizedCdCommand(command: string): boolean {
  return matchesNormalizedCommand(
    command,
    argv => {
      let i = 0
      while (i < argv.length && ENV_VAR_ASSIGN_RE.test(argv[i]!)) i++
      return stripShellKeywordsFromArgv(argv.slice(i))
    },
    tokens => {
      const cmd = tokens[0]
      return (
        cmd === 'cd' || cmd === 'pushd' || cmd === 'popd' || cmd === 'chdir'
      )
    },
  )
}

/**
 * Strip leading shell control-flow, negation, and grouping prefixes (such as
 * `! `, `do `, `then `, `else `, `elif `, `if `, `while `, `until `, `coproc `,
 * `{`, `(`) for deny/ask rule matching ONLY when legacy `splitCommand` leaves
 * shell keywords attached to a subcommand. Never use for `allow` rules.
 */
const SHELL_CONTROL_PREFIX_FOR_DENY_RE =
  /^(?:(?:!(?:\s+|(?=[({]))|(?:if|then|elif|else|do|while|until|coproc)\s+)|(?:\{|\()\s*)+/

export function stripShellControlPrefixesForDeny(command: string): string {
  let cur = command.trim()
  for (let i = 0; i < 8; i++) {
    const next = cur.replace(SHELL_CONTROL_PREFIX_FOR_DENY_RE, '').trim()
    if (next === cur) break
    cur = next
  }
  return cur.replace(/(?:\s*[})])+$/, '').trim()
}

/**
 * Checks if a compound command contains any cd command,
 * using normalized detection that handles env var prefixes and shell quotes.
 */
export function commandHasAnyCd(command: string): boolean {
  return splitCommand(command).some(subcmd =>
    isNormalizedCdCommand(subcmd.trim()),
  )
}

import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { splitCommand_DEPRECATED } from 'src/utils/bash/commands.js'
import { tryParseShellCommand } from 'src/utils/bash/shellQuote.js'
import { isAbsolute, resolve as resolvePath } from 'path'
import { getCwd } from 'src/utils/cwd.js'
import {
  expandTilde,
  isDangerousRemovalPath,
} from 'src/utils/permissions/pathValidation.js'
import type { PermissionResult } from 'src/utils/permissions/PermissionResult.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { getPlatform } from 'src/utils/platform.js'
import {
  checkWindowsGitBashDirectHomeRm,
  evaluateWindowsGitBashAutoModeImplicitRm,
} from 'src/utils/shell/rmGuard.js'
import {
  detectDangerousVariableRm,
  maskShellCommentsAndQuotes,
} from '../dangerousRmGuard.js'
import {
  ENV_VAR_ASSIGN_RE,
  SHELL_INLINE_NAMES,
  basenameCommand,
  dangerousRemovalAsk,
  shellQuoteTokenText,
  shellSplitTokens,
} from './constantsAndEnv.js'
import {
  eutPeelArgv,
  stripSafeWrappers,
  stripWrappersFromArgv,
} from './wrapperStripping.js'

const splitCommand = splitCommand_DEPRECATED

/**
 * densable f$_ / DDs — `$VAR/*` / `${VAR}/*` on rm/rmdir expands to `/*` when
 * the variable is unset/empty. Always require approval (circuitBreaker).
 */
const POSSIBLY_EMPTY_VAR_RM_TARGET =
  /^"?\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)"?\/(?:\*|\$|\/|["']|$)/

const RM_OR_RMDIR_PREFIX =
  /^(?:[A-Za-z_][A-Za-z0-9_]*\+?=[^\s]*\s+)*\\?(?:[^\s=]*\/)?(rm|rmdir)(?:\s|$)/

export function detectPossiblyEmptyVariableRm(
  command: string,
): { command: 'rm' | 'rmdir'; target: string } | null {
  if (!command.includes('$') || !/\brm(?:dir)?\b/.test(command)) {
    return null
  }
  // Official 2.1.348 (#440): mask comments and quoted text before splitting on
  // `;|&\n` so `echo "foo; rm -rf $DIR/"` or `# rm -rf $DIR/` is not misclassified.
  const maskedForSplit = maskShellCommentsAndQuotes(command, true)
  const segments: string[] = []
  let segStart = 0
  for (let i = 0; i < maskedForSplit.length; i++) {
    const ch = maskedForSplit[i]!
    if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') {
      segments.push(command.slice(segStart, i))
      if (ch === '|' && maskedForSplit[i + 1] === '|') i++
      segStart = i + 1
    } else if (
      ch === '&' &&
      maskedForSplit[i - 1] !== '<' &&
      maskedForSplit[i - 1] !== '>' &&
      maskedForSplit[i + 1] !== '>'
    ) {
      segments.push(command.slice(segStart, i))
      if (maskedForSplit[i + 1] === '&') i++
      segStart = i + 1
    }
  }
  segments.push(command.slice(segStart))

  for (const segment of segments) {
    let text = maskShellCommentsAndQuotes(
      segment.replace(/\\\r?\n/g, ' '),
      false,
    ).trimStart()
    while (text.startsWith('(') || text.startsWith('{')) {
      text = text.slice(1).trimStart()
    }
    const match = text.match(RM_OR_RMDIR_PREFIX)
    if (match === null) continue
    const cmd = match[1] === 'rmdir' ? 'rmdir' : 'rm'
    const rest = text.slice(match[0].length).split(/\s+/)
    if (rest.includes('--help') || rest.includes('--version')) {
      continue
    }
    for (let i = 0; i < rest.length; i++) {
      let token = rest[i] ?? ''
      token = token.replace(/[)\]}]+$/, '')
      if (token === '' || token.startsWith('-') || token.startsWith("'")) {
        continue
      }
      if (/^[\d&]*[<>]/.test(token)) {
        if (/^(?:[0-9]+|&)?(?:>>?[|&]?|<<?<?|<>)$/.test(token)) i++
        continue
      }
      if (POSSIBLY_EMPTY_VAR_RM_TARGET.test(token)) {
        return { command: cmd, target: token }
      }
    }
  }
  return null
}

/**
 * densable A6o bare wrappers (beyond sudo/doas/pkexec/command/env) that hide
 * `bash -c`. Gold eut uses per-wrapper value-flag sets (A6o) + P6o inline
 * `-c/--command` rewrite (flock/script) + M6o positional consume
 * (flock/script lockfile|typescript, taskset mask, chrt priority). Do **not**
 * invent xargs/su/chroot peels.
 */
const A6O_BARE_WRAPPERS = new Set([
  'watch',
  'ionice',
  'setsid',
  'taskset',
  'chrt',
  'strace',
  'ltrace',
  'flock',
  'script',
  'unshare',
  'nsenter',
  'exec',
  'builtin',
  'noglob',
  'nocorrect',
])

/** densable A6o value-taking flags — only these consume the next argv token. */
const A6O_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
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
  setsid: new Set(),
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
  builtin: new Set(),
  noglob: new Set(),
  nocorrect: new Set(),
}

/**
 * densable P6o — flags whose next token is an inline command body to rewrite
 * into argv (not a mere value to skip). env -S/--split-string is handled in
 * the env branch; flock/script -c/--command here.
 */
const A6O_P6O_COMMAND_FLAGS: Record<string, ReadonlySet<string>> = {
  flock: new Set(['-c', '--command']),
  script: new Set(['-c', '--command']),
}

/** densable M6o — consume one positional (lockfile / typescript / mask / priority). */
const A6O_M6O_POSITIONAL: Record<string, (token: string) => boolean> = {
  flock: () => true,
  script: () => true,
  taskset: token => /^(0x[\da-f]+|\d+)$/i.test(token),
  chrt: token => /^\d+$/.test(token),
}

/**
 * densable eut P6o body rewrite: prefer shell-quote reparse so
 * `bash -c "rm -rf /"` stays a proper -c script token; fall back to gold's
 * whitespace split only when parse fails.
 */
function rewriteP6oCommandBody(body: string): string[] | null {
  const trimmed = body.trim()
  if (trimmed === '') return null
  const parsed = tryParseShellCommand(trimmed)
  if (parsed.success) {
    const toks = parsed.tokens.filter(
      (t): t is string => typeof t === 'string' && t.length > 0,
    )
    if (toks.length > 0 && toks[0] !== '') return toks
    return null
  }
  const split = trimmed.split(/\s+/).filter(t => t.length > 0)
  if (split.length === 0 || split[0] === '') return null
  return split
}

/**
 * Peel privilege / dispatcher prefixes that hide `bash -c` from a leading
 * argv match: `sudo`, `doas`, `pkexec`, `command`, `env`, plus gold A6o
 * wrappers (per-wrapper value flags + P6o rewrite + M6o positional). Safe
 * wrappers (timeout/nice/…) are already removed by stripSafeWrappers /
 * stripWrappersFromArgv.
 */
function peelPrivilegePrefixes(tokens: string[]): string[] {
  let cur = tokens
  let i = 0
  while (i < cur.length) {
    // sudo/doas/pkexec accept `VAR=val` before the command
    // (`sudo FOO=1 bash -c …`). Also re-peel mid-stack assigns left after
    // wrapper strip (`env timeout 5 BAR=2 bash -c …`).
    if (ENV_VAR_ASSIGN_RE.test(cur[i]!)) {
      i++
      continue
    }
    const name = basenameCommand(cur[i]!)
    if (name === 'sudo' || name === 'doas' || name === 'pkexec') {
      i++
      while (i < cur.length && cur[i]!.startsWith('-')) {
        const flag = cur[i]!
        // Common value-taking short/long flags — consume the next token.
        if (
          flag === '-u' ||
          flag === '-g' ||
          flag === '-C' ||
          flag === '-p' ||
          flag === '--user' ||
          flag === '--group' ||
          flag === '--prompt' ||
          flag === '--role' ||
          flag === '--type'
        ) {
          i += 2
        } else {
          i++
        }
      }
      continue
    }
    if (name === 'command') {
      i++
      while (i < cur.length && /^-[pvV]+$/.test(cur[i]!)) i++
      continue
    }
    if (name === 'env') {
      // densable P6o for env: -S/--split-string rewrites the body into argv.
      const envP6o = new Set(['-S', '--split-string'])
      const envValueFlags = new Set(['-u', '--unset', '-C', '--chdir'])
      i++
      while (i < cur.length) {
        const t = cur[i]!
        if (ENV_VAR_ASSIGN_RE.test(t)) {
          i++
          continue
        }
        if (!t.startsWith('-')) break
        // -- ends env options
        if (t === '--') {
          i++
          break
        }
        if (envP6o.has(t) && cur[i + 1] !== undefined) {
          const body = rewriteP6oCommandBody(cur[i + 1]!)
          if (body === null) return tokens
          cur = body
          i = 0
          break
        }
        const eq = t.indexOf('=')
        if (eq > 0 && envP6o.has(t.slice(0, eq))) {
          const body = rewriteP6oCommandBody(t.slice(eq + 1))
          if (body === null) return tokens
          cur = body
          i = 0
          break
        }
        if (t.length > 2 && t[1] !== '-' && envP6o.has(t.slice(0, 2))) {
          const body = rewriteP6oCommandBody(t.slice(2))
          if (body === null) return tokens
          cur = body
          i = 0
          break
        }
        if (envValueFlags.has(t)) {
          i += 2
        } else {
          i++
        }
      }
      continue
    }
    if (A6O_BARE_WRAPPERS.has(name)) {
      const valueFlags = A6O_VALUE_FLAGS[name] ?? new Set<string>()
      const p6oFlags = A6O_P6O_COMMAND_FLAGS[name]
      const m6o = A6O_M6O_POSITIONAL[name]
      let b = i + 1
      let commandBody: string | undefined
      let consumedPositional = false
      while (b < cur.length) {
        const tok = cur[b]!
        if (tok === '--') {
          b++
          if (
            !consumedPositional &&
            m6o !== undefined &&
            b + 1 < cur.length &&
            m6o(cur[b]!)
          ) {
            consumedPositional = true
            b++
            continue
          }
          break
        }
        if (p6oFlags !== undefined) {
          if (p6oFlags.has(tok) && cur[b + 1] !== undefined) {
            const body = cur[b + 1]!.trim()
            if (body !== '') {
              commandBody = body
              break
            }
            b += 2
            continue
          }
          const eq = tok.indexOf('=')
          if (eq > 0 && p6oFlags.has(tok.slice(0, eq))) {
            const body = tok.slice(eq + 1).trim()
            if (body !== '') {
              commandBody = body
              break
            }
            b++
            continue
          }
          if (
            tok.length > 2 &&
            tok[1] !== '-' &&
            p6oFlags.has(tok.slice(0, 2))
          ) {
            const body = tok.slice(2).trim()
            if (body !== '') {
              commandBody = body
              break
            }
            b++
            continue
          }
        }
        // Flag peel: only A6o value-flag set consumes next token. Boolean
        // flags like nsenter/unshare `-m` must NOT eat the shell.
        if (tok.startsWith('-') && (tok !== '-' || m6o === undefined)) {
          b += valueFlags.has(tok) && b + 1 < cur.length ? 2 : 1
          continue
        }
        if (!consumedPositional && m6o?.(tok) && b + 1 < cur.length) {
          consumedPositional = true
          b++
          continue
        }
        break
      }
      if (commandBody !== undefined) {
        const body = rewriteP6oCommandBody(commandBody)
        if (body === null) return tokens
        cur = body
        i = 0
        continue
      }
      if (b >= cur.length) return cur.slice(b)
      i = b
      continue
    }
    break
  }
  return cur.slice(i)
}

const INLINE_SHELL_MAX_SCRIPT_LENGTH = 2000

const NON_SIMPLE_SHELL_SCRIPT_KEYWORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'for',
  'select',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'function',
  'eval',
  'trap',
  'source',
  '.',
])

function hasUnquotedAnsiCString(command: string): boolean {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '\\') {
      i++
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      continue
    }
    if (ch === '$' && command[i + 1] === "'") {
      return true
    }
    if (ch === "'" || ch === '"') {
      quote = ch
    }
  }
  return false
}

function isNonSimpleShellDashCScript(script: string): boolean {
  const parts = splitCommand(script)
  const units = parts.length > 0 ? parts : [script]
  for (const unit of units) {
    const tokens = shellSplitTokens(unit.trim())
    let idx = 0
    while (idx < tokens.length && ENV_VAR_ASSIGN_RE.test(tokens[idx]!)) {
      idx++
    }
    const cmd = tokens[idx]
    if (!cmd) continue
    if (
      NON_SIMPLE_SHELL_SCRIPT_KEYWORDS.has(cmd) ||
      cmd.startsWith('{') ||
      cmd.startsWith('(') ||
      cmd === '[[' ||
      cmd === '(('
    ) {
      return true
    }
  }
  return false
}

function extractShellDashCFromSimple(
  command: string,
  depth: number,
): { scripts: string[]; hadShellDashC: boolean; unreadable: boolean } {
  const stripped = stripSafeWrappers(command)
  const parsed = tryParseShellCommand(stripped)
  if (!parsed.success) {
    const looksLike =
      /\b(?:bash|sh|zsh|dash|ksh|mksh|ash|hush|rbash)\b/.test(stripped) &&
      /-[a-zA-Z]*c/.test(stripped)
    if (looksLike && shouldPromptUnreadableShellDashC(stripped)) {
      return { scripts: [], hadShellDashC: true, unreadable: true }
    }
    return { scripts: [], hadShellDashC: false, unreadable: false }
  }
  const rawTokens = parsed.tokens.filter(
    (t): t is string => typeof t === 'string' && t.length > 0,
  )
  // Skip leading VAR=val (same as detectDangerousLiteralRmInCommand) so
  // `FOO=1 bash -c "rm -rf /"` still unwraps — stripSafeWrappers only
  // removes safe-list assigns, leaving arbitrary assigns as tokens[0].
  // peelPrivilegePrefixes also strips VAR=val after sudo/doas/pkexec and
  // mid-stack after wrapper peel (`sudo FOO=1 …`, `timeout 5 BAR=2 …`).
  let tokens = rawTokens
  while (tokens.length > 0 && ENV_VAR_ASSIGN_RE.test(tokens[0]!)) {
    tokens = tokens.slice(1)
  }
  // Alternate privilege peel (sudo/env/command + VAR=val) with argv wrapper
  // strip (timeout/nice/nohup/time) until stable — `sudo timeout 5 bash -c …`
  // otherwise leaves `timeout` in front of bash and misses -c.
  for (let round = 0; round < 8; round++) {
    const peeled = peelPrivilegePrefixes(tokens)
    const stripped = stripWrappersFromArgv(peeled)
    if (
      stripped.length === tokens.length &&
      stripped.every((t, i) => t === tokens[i])
    ) {
      tokens = stripped
      break
    }
    tokens = stripped
  }
  if (tokens.length === 0) {
    return { scripts: [], hadShellDashC: false, unreadable: false }
  }
  // densable d5o — peel busybox|toybox when next token is an inline shell.
  {
    const applet = basenameCommand(tokens[0]!)
    if (
      (applet === 'busybox' || applet === 'toybox') &&
      tokens[1] &&
      SHELL_INLINE_NAMES.has(basenameCommand(tokens[1]!))
    ) {
      tokens = tokens.slice(1)
    }
  }
  if (tokens.length === 0) {
    return { scripts: [], hadShellDashC: false, unreadable: false }
  }
  const name = basenameCommand(tokens[0]!)
  if (!SHELL_INLINE_NAMES.has(name)) {
    return { scripts: [], hadShellDashC: false, unreadable: false }
  }
  // #594 (SEA `VSr`): scan flags, stop at `--`/`-`/positional, skip option args,
  // and mark unknown `--` or invalid short flags as unreadable.
  const args = tokens.slice(1)
  const isBashLike = /^(?:r?ba)?sh$/.test(name)
  const isKshLike = /ksh$/.test(name)
  let sawDashC = false
  let unreadableFlag = false
  let argIdx = 0
  for (; argIdx < args.length; argIdx++) {
    const arg = args[argIdx]!
    if (arg === '-' || arg === '--') {
      argIdx++
      break
    }
    if (!/^[-+]./.test(arg)) {
      break
    }
    const bashLongOpt = isBashLike
      ? /^--?(?:login|posix|noprofile|norc|noediting|verbose|restricted|debugger|dump-(?:po-)?strings|wordexp|pretty-print|help|version|(rcfile|init-file))$/.exec(
          arg,
        )
      : null
    if (bashLongOpt !== null) {
      argIdx += bashLongOpt[1] === undefined ? 0 : 1
    } else if (arg.startsWith('--')) {
      unreadableFlag = true
    } else {
      unreadableFlag ||=
        (isBashLike && /[^abcefhiklmnoprstuvxBCDEHIOPT]/.test(arg.slice(1))) ||
        (isKshLike && /[oO]./.test(arg))
      sawDashC ||= arg.startsWith('-') && arg.includes('c')
      argIdx += arg.match(/[oO]/g)?.length ?? 0
    }
  }
  if (unreadableFlag) {
    return args.some(a => /^-[A-Za-z]*c/.test(a))
      ? { scripts: [args.join(' ')], hadShellDashC: true, unreadable: true }
      : { scripts: [], hadShellDashC: false, unreadable: false }
  }
  const script = args[argIdx]
  if (!sawDashC || script === undefined) {
    return { scripts: [], hadShellDashC: false, unreadable: false }
  }
  if (script === '') {
    return { scripts: [], hadShellDashC: true, unreadable: true }
  }
  if (
    script.length > INLINE_SHELL_MAX_SCRIPT_LENGTH ||
    hasUnquotedAnsiCString(stripped) ||
    isNonSimpleShellDashCScript(script)
  ) {
    return { scripts: [script], hadShellDashC: true, unreadable: true }
  }
  const nested = extractShellDashCScripts(script, depth + 1)
  // Nested -c quote collapse (outer parse yields `bash -c bash -c "rm` /
  // `bash`) — if we still see nested -c + rm but lost critical path
  // markers, fail closed. Also fail closed when nesting remains after
  // depth budget (L3+) and rm is present.
  let nestedUnreadable = nested.unreadable
  if (nested.hadShellDashC && /\brm(?:dir)?\b/.test(script)) {
    const joined = nested.scripts.join(' ')
    const lostCriticalPath =
      /(?:\/|\$HOME|~)/.test(script) && !/(?:\/|\$HOME|~)/.test(joined)
    const stillLooksNested =
      /\b(?:bash|sh|zsh|dash|ksh|ash)\b/.test(joined) &&
      /-[a-zA-Z]*c/.test(joined)
    if (lostCriticalPath || stillLooksNested) {
      nestedUnreadable = true
    }
  }
  return {
    scripts: [script, ...nested.scripts],
    hadShellDashC: true,
    unreadable: nestedUnreadable,
  }
}

/**
 * densable 2.1.289 — unwrap `bash -c` / `sh -c` / `bash -lc` script bodies so
 * dangerous-rm checks see the inner command (bypassPermissions / Bash allow
 * rules must not skip them).
 *
 * Walks every simple command from `;` / `&&` / `||` / `|` compounds and peels
 * `sudo` / `command` / `env` prefixes so
 * `echo hi; sudo bash -c "rm -rf /"` still asks.
 */
export function extractShellDashCScripts(
  command: string,
  depth = 0,
): { scripts: string[]; hadShellDashC: boolean; unreadable: boolean } {
  if (depth > 3) {
    return { scripts: [], hadShellDashC: true, unreadable: true }
  }
  // Always try the whole string first — splitCommand mangles nested quotes
  // inside a leading `bash -c "…"` and would lose critical paths.
  const results = [extractShellDashCFromSimple(command, depth)]
  // Also walk ;/&&/||/| sides for `echo; bash -c …` / pipes.
  const parts = splitCommand(command)
  if (parts.length > 1) {
    for (const part of parts) {
      results.push(extractShellDashCFromSimple(part, depth))
    }
  }
  const scripts: string[] = []
  let hadShellDashC = false
  let unreadable = false
  for (const one of results) {
    hadShellDashC = hadShellDashC || one.hadShellDashC
    unreadable = unreadable || one.unreadable
    for (const s of one.scripts) {
      if (!scripts.includes(s)) scripts.push(s)
    }
  }
  return { scripts, hadShellDashC, unreadable }
}

function detectDangerousLiteralRmInCommand(
  command: string,
  cwd: string = getCwd(),
): { command: 'rm' | 'rmdir'; path: string } | null {
  const stripped = stripSafeWrappers(command)
  const parsed = tryParseShellCommand(stripped)
  if (!parsed.success) return null
  const tokens = parsed.tokens
    .map(shellQuoteTokenText)
    .filter((t): t is string => t !== null && t.length > 0)
  let i = 0
  while (i < tokens.length) {
    const t = tokens[i]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      i++
      continue
    }
    break
  }
  if (i >= tokens.length) return null
  const name = basenameCommand(tokens[i]!)
  if (name !== 'rm' && name !== 'rmdir') return null
  const cmd = name === 'rmdir' ? 'rmdir' : 'rm'
  for (let j = i + 1; j < tokens.length; j++) {
    let token = tokens[j]!
    if (token === '--') {
      continue
    }
    if (token.startsWith('-') && token !== '-') continue
    token = token.replace(/^['"]|['"]$/g, '')
    if (token === '' || token.includes('$') || token.includes('`')) continue
    const absolute = isAbsolute(expandTilde(token))
      ? expandTilde(token)
      : resolvePath(cwd, expandTilde(token))
    if (isDangerousRemovalPath(absolute)) {
      return { command: cmd, path: absolute }
    }
  }
  return null
}

/**
 * Official 2.1.323 #2012: track candidate working directories across `cd` /
 * `chdir` / `pushd` / `popd` in a compound command so `rm` checks judge from
 * every target directory (not only the initial cwd) even under bypass
 * permissions or a Bash allow rule.
 */
function advanceTrackedDirsForUnit(
  tokens: readonly string[],
  initialCwd: string,
  state: {
    candidateDirs: Set<string>
    currentCwd: string | undefined
    prevCwd: string | undefined
    dirStack: Array<string | undefined>
  },
): boolean {
  const cmdName = tokens[0] ? basenameCommand(tokens[0]) : undefined
  if (
    cmdName !== 'cd' &&
    cmdName !== 'chdir' &&
    cmdName !== 'pushd' &&
    cmdName !== 'popd'
  ) {
    return false
  }
  const args = tokens.slice(1)
  const positionals = args.filter(
    a => a !== '--' && (a === '-' || !a.startsWith('-')),
  )
  const target =
    positionals.length === 1
      ? positionals[0]
      : positionals.length === 0 && (cmdName === 'cd' || cmdName === 'chdir')
        ? '~'
        : undefined
  const nonStdFlags = args.filter(
    a => a !== '--' && a !== '-' && a.startsWith('-') && !/^-[PLe@]+$/.test(a),
  )
  if (
    (cmdName === 'pushd' || cmdName === 'popd') &&
    nonStdFlags.length === 1 &&
    nonStdFlags[0] === '-n'
  ) {
    return true
  }
  const isStaticTarget =
    cmdName !== 'popd' &&
    nonStdFlags.length === 0 &&
    target !== undefined &&
    target !== '-' &&
    !/^[+-]\d+$/.test(target) &&
    !/[*?[\]$`(){}|;&<>]/.test(target) &&
    !(target.startsWith('~') && target !== '~' && !target.startsWith('~/'))
  const stackSwap =
    nonStdFlags.length === 0
      ? cmdName === 'popd'
        ? positionals.length === 0 && state.dirStack.length > 0
          ? { dir: state.dirStack.pop() }
          : undefined
        : target === '-' && state.prevCwd !== undefined
          ? { dir: state.prevCwd }
          : undefined
      : undefined
  if (stackSwap !== undefined) {
    const old = state.currentCwd
    state.currentCwd = stackSwap.dir
    state.prevCwd = old
  } else if (isStaticTarget && target !== undefined) {
    if (cmdName === 'pushd') state.dirStack.push(state.currentCwd)
    state.prevCwd = state.currentCwd
    const expanded = expandTilde(target)
    state.candidateDirs.add(resolvePath(initialCwd, expanded))
    if (state.currentCwd !== undefined) {
      state.currentCwd = resolvePath(state.currentCwd, expanded)
      state.candidateDirs.add(state.currentCwd)
    }
  } else {
    if (cmdName === 'pushd') state.dirStack.push(state.currentCwd)
    state.prevCwd = state.currentCwd
    state.currentCwd = undefined
  }
  return true
}

/**
 * densable eut → RH: after A6o/P6o/M6o peel, if argv head is rm/rmdir, ask on
 * dangerous literal / empty-expansion targets. shellDashC only covers bodies
 * that still contain an inner shell -c; bare `flock -c "rm -rf /"` /
 * `env -S "rm -rf /"` rewrites to bare rm and must hit this gate.
 */
export function checkDangerousRmAfterEutPeel(
  command: string,
  initialCwd: string = getCwd(),
  opts?: {
    mode?: string
    platform?: string
    homeDir?: string
    workingDirs?: readonly string[]
  },
): PermissionResult | null {
  const autoModeImplicitCheck =
    opts?.mode === 'auto'
      ? evaluateWindowsGitBashAutoModeImplicitRm(command, {
          cwd: initialCwd,
          mode: opts.mode,
          platform: opts.platform ?? getPlatform(),
          shell: 'bash',
          homeDir: opts.homeDir,
          workingDirs: opts.workingDirs,
        })
      : null
  const parts = (() => {
    const split = splitCommand(command)
    return split.length > 0 ? split : [command]
  })()
  const dirState = {
    candidateDirs: new Set<string>([initialCwd]),
    currentCwd: initialCwd as string | undefined,
    prevCwd: undefined as string | undefined,
    dirStack: [] as Array<string | undefined>,
  }
  for (const unit of parts) {
    const stripped = stripSafeWrappers(unit)
    const parsed = tryParseShellCommand(stripped)
    if (!parsed.success) continue
    let tokens = parsed.tokens
      .map(shellQuoteTokenText)
      .filter((t): t is string => t !== null && t.length > 0)
    if (advanceTrackedDirsForUnit(tokens, initialCwd, dirState)) {
      continue
    }
    tokens = eutPeelArgv(tokens, { wide: true })
    if (tokens.length === 0) continue
    {
      const applet = basenameCommand(tokens[0]!)
      if (
        (applet === 'busybox' || applet === 'toybox') &&
        tokens[1] &&
        SHELL_INLINE_NAMES.has(basenameCommand(tokens[1]!))
      ) {
        tokens = tokens.slice(1)
      }
    }
    if (tokens.length === 0) continue
    const name = basenameCommand(tokens[0]!)
    if (name !== 'rm' && name !== 'rmdir') continue

    const peeledCommand = tokens.join(' ')
    const emptyVar = detectDangerousVariableRm(peeledCommand, {
      mayBeUnset: () => true,
    })
    if (emptyVar) {
      return dangerousRemovalAsk(
        emptyVar.command,
        `Dangerous ${emptyVar.command} operation detected: '${emptyVar.target}'\n\nThis target is a shell variable expansion that points at the filesystem root (or a top-level directory) when the variable is unset or empty. e.g. \`rm -rf $UNSET/*\` becomes \`rm -rf /*\`. This requires explicit approval and cannot be auto-allowed by permission rules.`,
        `on possibly-empty variable path: ${emptyVar.target}`,
        emptyVar.removalRule,
      )
    }
    for (const candidateCwd of dirState.candidateDirs) {
      const literal = detectDangerousLiteralRmInCommand(
        peeledCommand,
        candidateCwd,
      )
      if (literal) {
        if (autoModeImplicitCheck?.eligibleForAutoModeCheck) {
          return {
            behavior: 'ask',
            message: `Auto mode checking Git Bash ${literal.command} in '${autoModeImplicitCheck.effectiveDir}'`,
            decisionReason: {
              type: 'safetyCheck',
              reason: `Git Bash implicit ${literal.command} in subdirectory '${autoModeImplicitCheck.effectiveDir}' (checked by auto mode)`,
              classifierApprovable: true,
              circuitBreaker: 'dangerousRemoval',
            },
            suggestions: [],
          }
        }
        return dangerousRemovalAsk(
          literal.command,
          `Dangerous ${literal.command} operation detected: '${literal.path}'\n\nThis command would remove a critical system directory. This requires explicit approval and cannot be auto-allowed by permission rules.`,
          `on critical path: ${literal.path}`,
          'critical_path',
        )
      }
    }
  }
  return null
}

const AWK_COMMANDS = new Set(['awk', 'gawk', 'mawk', 'nawk'])

/**
 * #673 (SEA `Jfn(e)`): Refuse dangerous awk constructs (`system()`, command pipes,
 * `@load`/`@include`/`@indirect` calls, `extension()`, `/inet[46]?/`) so
 * worktree-isolated or rule-allowed sessions cannot bypass isolation via awk.
 */
export function checkDangerousAwkProgram(program: string): string | false {
  if (/(?<![A-Za-z_])system[\s\\]*\(/.test(program)) {
    return 'awk program contains system() which executes arbitrary commands'
  }
  if (
    /(?:^|[^|])\|&?[^/|%";#{}]*"/.test(program) ||
    /(?:^|[^|])\|&?[\s\\]*getline\b/.test(program)
  ) {
    return 'awk program contains a command pipe (| "cmd" or | getline) which executes arbitrary commands'
  }
  if (
    /@[\s\\]*(?:load|include)\b|@[\s\\]*\w+(?:::\w+)?(?:\[[^\]]*\])*[\s\\]*\(/.test(
      program,
    )
  ) {
    return 'awk program contains @load/@include or an @indirect call which can execute arbitrary code'
  }
  if (/(?<![A-Za-z_])extension[\s\\]*\(/.test(program)) {
    return 'awk program contains extension() which loads arbitrary native code (legacy gawk)'
  }
  if (/"\/inet[46]?\//.test(program)) {
    return 'awk program opens a gawk /inet/ network socket which can exfiltrate data'
  }
  return false
}

export const FIND_PRUNE_DELETE_REFUSAL_MESSAGE =
  "find: -prune does nothing with -delete, because -delete visits each folder's contents first. Nothing was deleted. Use -exec rm {} + in place of -delete."

/**
 * Official 2.1.353 (#161): refuse `find` commands that combine BOTH `-prune`
 * and `-delete`. On macOS and Linux, `-delete` implies `-depth`, which visits
 * directory contents before `-prune` can skip them and deletes inside pruned
 * folders.
 */
function findTokensHavePruneAndDelete(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false
  const peeled = eutPeelArgv([...tokens], { wide: true })
  if (peeled.length === 0) return false
  const cmdName = basenameCommand(peeled[0]!).toLowerCase()
  if (cmdName !== 'find' && cmdName !== 'gfind') return false

  let sawPrune = false
  let sawDelete = false
  let inExec = false
  for (let i = 1; i < peeled.length; i++) {
    const tok = peeled[i]!
    if (inExec) {
      if (tok === ';' || tok === '+' || tok === '\\;') {
        inExec = false
      }
      continue
    }
    if (
      tok === '-exec' ||
      tok === '-execdir' ||
      tok === '-ok' ||
      tok === '-okdir'
    ) {
      inExec = true
      continue
    }
    if (tok === '-prune') {
      sawPrune = true
    } else if (tok === '-delete') {
      sawDelete = true
    }
    if (sawPrune && sawDelete) return true
  }
  return false
}

export function checkFindPruneWithDelete(
  command: string,
): PermissionResult | null {
  if (!command.includes('-prune') || !command.includes('-delete')) {
    return null
  }
  const inspectText = (text: string): boolean => {
    const units = splitCommand(text)
    for (const unit of units.length > 0 ? units : [text]) {
      const stripped = stripSafeWrappers(unit)
      const parsed = tryParseShellCommand(stripped)
      const tokens = parsed.success
        ? parsed.tokens
            .map(shellQuoteTokenText)
            .filter((t): t is string => t !== null && t.length > 0)
        : shellSplitTokens(stripped)
      if (findTokensHavePruneAndDelete(tokens)) {
        return true
      }
    }
    return false
  }

  let matched = inspectText(command)
  if (!matched) {
    const { scripts } = extractShellDashCScripts(command)
    for (const script of scripts) {
      if (inspectText(script)) {
        matched = true
        break
      }
    }
  }
  if (!matched) return null
  return {
    behavior: 'deny',
    message: FIND_PRUNE_DELETE_REFUSAL_MESSAGE,
    decisionReason: {
      type: 'other',
      reason: FIND_PRUNE_DELETE_REFUSAL_MESSAGE,
    },
  }
}

export function checkDangerousAwkInCommand(
  command: string,
): PermissionResult | null {
  const units = splitCommand(command)
  for (const unit of units.length > 0 ? units : [command]) {
    const tokens = shellSplitTokens(unit)
    if (tokens.length === 0) continue
    const cmdName = tokens[0]!.replace(/^.*\//, '').toLowerCase()
    if (!AWK_COMMANDS.has(cmdName)) continue
    for (const arg of tokens.slice(1)) {
      const reason = checkDangerousAwkProgram(arg)
      if (reason !== false) {
        return {
          behavior: 'ask',
          message: reason,
          decisionReason: { type: 'other', reason },
        }
      }
    }
  }
  return null
}

const ANSI_C_QUOTE_ESCAPE_RE = /\$'(?:\\'|[^'])*\\[xuUc0-7]/

function hasAnsiCQuoteEscape(script: string): boolean {
  return [script, script.replace(/\\\n/g, '')].some(
    candidate =>
      ANSI_C_QUOTE_ESCAPE_RE.test(candidate) ||
      ANSI_C_QUOTE_ESCAPE_RE.test(candidate.replace(/'(?:\\'|"'")'/g, "'")),
  )
}

function braceTokenExpandsToRm(token: string): boolean {
  const match = /^([^{]*)\{([^{}]*)\}(.*)$/s.exec(token.replace(/["'\\]/g, ''))
  return (
    match !== null &&
    match[2]!
      .split(/,|\.\./)
      .some(part =>
        /(?:^|\/)rm(?:dir)?$/i.test(`${match[1]}${part}${match[3]}`),
      )
  )
}

const ANSI_C_QUOTE_DECODE_RE =
  /\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})|c(.))/g

function decodeAnsiCQuotedEscapes(script: string): string {
  return script.replace(
    /\$'((?:\\.|[^'])*)'/g,
    (_whole, inner: string) =>
      `'${inner.replace(
        ANSI_C_QUOTE_DECODE_RE,
        (
          m,
          hex?: string,
          u4?: string,
          u8?: string,
          oct?: string,
          ctrl?: string,
        ) => {
          try {
            if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16))
            if (u4 !== undefined) return String.fromCodePoint(parseInt(u4, 16))
            if (u8 !== undefined) return String.fromCodePoint(parseInt(u8, 16))
            if (oct !== undefined) return String.fromCharCode(parseInt(oct, 8))
            if (ctrl !== undefined) {
              return String.fromCharCode(ctrl.toUpperCase().charCodeAt(0) & 31)
            }
          } catch {
            // Invalid code point — preserve original escape
          }
          return m
        },
      )}'`,
  )
}

function mayContainRmInvocation(script: string): boolean {
  const rmWordRe =
    /(?:^|[^\w.-]|\$\{[^{}:-]*:?-)rm(?:dir)?(?:\.exe)?(?![\w.-])/i
  const varPatterns = [
    /\$[=~^]*(?:[A-Za-z_]\w*|[0-9]+|[@*#?!$-]|\{[^{}]*\})/g,
    /\$(?:[0-9]+|[@*#?!$-]|\{[^{}]*\})/g,
  ]
  const unwrapDefault = (s: string): string =>
    s.replace(/\$\{[^{}:=?+-]*:?[-=?+]([^{}]*)\}/g, '$1')
  const joined = script.replace(/\\\n/g, '')
  const decoded = decodeAnsiCQuotedEscapes(joined)
  const dequote = (s: string): string => s.replace(/\$(?=['"])|['"\\]/g, '')
  const baseForms = [
    joined,
    decoded,
    dequote(joined),
    dequote(decoded),
    dequote(joined.replace(/\\[ntr]/g, ' ')),
    dequote(decoded.replace(/\\[ntr]/g, ' ')),
  ].flatMap(form => [form, unwrapDefault(form)])
  const expandedForms = varPatterns.flatMap(re =>
    [' ', ''].flatMap(rep => [
      dequote(unwrapDefault(joined).replace(re, rep)),
      ...baseForms.map(form => form.replace(re, rep)),
    ]),
  )
  if ([...baseForms, ...expandedForms].some(form => rmWordRe.test(form))) {
    return true
  }
  return [
    ...shellSplitTokens(joined),
    ...shellSplitTokens(dequote(joined)),
  ].some(token => braceTokenExpandsToRm(token.replace(/\.exe$/i, '')))
}

/**
 * #594 (SEA `PAe` / `qSr`): Only prompt for unreadable `-c` scripts if
 * `CLAUDE_CODE_STRICT_INLINE_SHELL_RM_PROMPT=1` (or `tengu_pale_kestrel` is off)
 * OR the script may construct an `rm`/`rmdir` call or uses `$'...'` ANSI-C escape sequences.
 */
function isRelaxedInlineShellRmPromptEnabled(): boolean {
  return (
    !isEnvTruthy(process.env.CLAUDE_CODE_STRICT_INLINE_SHELL_RM_PROMPT) &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_pale_kestrel', true)
  )
}

export function shouldPromptUnreadableShellDashC(
  ...scripts: string[]
): boolean {
  if (!isRelaxedInlineShellRmPromptEnabled()) {
    return true
  }
  return scripts.some(s => mayContainRmInvocation(s) || hasAnsiCQuoteEscape(s))
}

/**
 * densable 2.1.289 — ask before dangerous rm inside bash/sh -c, even under
 * bypassPermissions or a whole-shell allow rule.
 */
export function checkDangerousRmInShellDashC(
  command: string,
): PermissionResult | null {
  if (isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_INLINE_SHELL_RM_PROMPT)) {
    return null
  }
  const { scripts, hadShellDashC, unreadable } =
    extractShellDashCScripts(command)
  if (!hadShellDashC) return null

  if (unreadable && shouldPromptUnreadableShellDashC(command)) {
    // Official 2.1.328 `ZLe` / `gmt`: prompt on strict mode
    // (`CLAUDE_CODE_STRICT_INLINE_SHELL_RM_PROMPT=1`), when the command may
    // invoke `rm`, or when it uses `$'...'` ANSI-C escape sequences (e.g.
    // `bash -c $'a=\x72; ${a}m -rf /'`).
    return dangerousRemovalAsk(
      'rm',
      'This command passes a shell -c script that runs rm, and Claude Code could not check the script for dangerous removals. Approve only if you have read the script.',
      'in a shell -c script that could not be checked',
    )
  }

  for (const script of scripts) {
    // Walk ;/&&/||/| inside the -c body — leading `echo` must not hide `rm`.
    const units = (() => {
      const parts = splitCommand(script)
      return parts.length > 0 ? parts : [script]
    })()
    for (const unit of units) {
      // Nested shell -c inside the script body.
      const nested = extractShellDashCScripts(unit)
      if (
        nested.unreadable &&
        shouldPromptUnreadableShellDashC(command, unit)
      ) {
        return dangerousRemovalAsk(
          'rm',
          'This command passes a shell -c script that runs rm, and Claude Code could not check the script for dangerous removals. Approve only if you have read the script.',
          'in a shell -c script that could not be checked',
        )
      }
      const emptyVar = detectPossiblyEmptyVariableRm(unit)
      if (emptyVar) {
        return dangerousRemovalAsk(
          emptyVar.command,
          `Dangerous ${emptyVar.command} operation in a shell -c script: its target is built from a variable or command output known only when it runs, and if that is empty the ${emptyVar.command} can reach a directory like / or your home directory. This requires explicit approval and cannot be auto-allowed by permission rules. Pass a literal path, or guard the value with \${NAME:?}.`,
          `in a shell -c script, on a target built from a value known only when it runs (${emptyVar.target})`,
        )
      }
      const literal = detectDangerousLiteralRmInCommand(unit)
      if (literal) {
        return dangerousRemovalAsk(
          literal.command,
          `Dangerous ${literal.command} operation detected inside a shell -c script: '${literal.path}'\n\nThis command would remove a critical system directory. This requires explicit approval and cannot be auto-allowed by permission rules.`,
          `in a shell -c script on critical path: ${literal.path}`,
        )
      }
      // Nested scripts already unwrapped into `scripts` by extractShellDashCScripts;
      // also scan nested units' own simple commands for literal/empty-var rm.
      for (const nestedScript of nested.scripts) {
        const nestedUnits = (() => {
          const parts = splitCommand(nestedScript)
          return parts.length > 0 ? parts : [nestedScript]
        })()
        for (const nestedUnit of nestedUnits) {
          const nestedEmpty = detectPossiblyEmptyVariableRm(nestedUnit)
          if (nestedEmpty) {
            return dangerousRemovalAsk(
              nestedEmpty.command,
              `Dangerous ${nestedEmpty.command} operation in a shell -c script: its target is built from a variable or command output known only when it runs, and if that is empty the ${nestedEmpty.command} can reach a directory like / or your home directory. This requires explicit approval and cannot be auto-allowed by permission rules. Pass a literal path, or guard the value with \${NAME:?}.`,
              `in a shell -c script, on a target built from a value known only when it runs (${nestedEmpty.target})`,
            )
          }
          const nestedLiteral = detectDangerousLiteralRmInCommand(nestedUnit)
          if (nestedLiteral) {
            return dangerousRemovalAsk(
              nestedLiteral.command,
              `Dangerous ${nestedLiteral.command} operation detected inside a shell -c script: '${nestedLiteral.path}'\n\nThis command would remove a critical system directory. This requires explicit approval and cannot be auto-allowed by permission rules.`,
              `in a shell -c script on critical path: ${nestedLiteral.path}`,
            )
          }
        }
      }
    }
  }
  return null
}

/**
 * Official 2.1.348 (#431): Refuse an `rm` of the user's home folder typed
 * directly in a Windows Git Bash command (`rm -rf ~`, `rm -rf $HOME`,
 * `rm -rf /c/Users/<user>`), but NOT inside a script, `bash -c`, or PowerShell.
 */
export function checkWindowsDirectHomeRmInCommand(
  command: string,
  opts?: {
    platform?: string
    shell?: 'bash' | 'powershell'
    homeDir?: string
    cwd?: string
    env?: NodeJS.ProcessEnv
  },
): PermissionResult | null {
  const hit = checkWindowsGitBashDirectHomeRm(command, {
    platform: opts?.platform ?? getPlatform(),
    shell: opts?.shell ?? 'bash',
    homeDir: opts?.homeDir,
    cwd: opts?.cwd ?? getCwd(),
    env: opts?.env,
  })
  if (!hit) return null
  return {
    behavior: 'deny',
    message: hit.message,
    decisionReason: {
      type: 'safetyCheck',
      reason: hit.message,
      classifierApprovable: false,
      circuitBreaker: 'dangerousRemoval',
    },
  }
}

/**
 * Official 2.1.358 (#358): On Windows in auto mode, allow auto mode to check an
 * `rm` in Git Bash whose target isn't written out (such as `cd out && rm -rf *`)
 * instead of blocking with `classifierApprovable: false`.
 */
export function maybeAllowAutoModeCheckForWindowsImplicitRm(
  command: string,
  result: PermissionResult,
  opts: {
    mode?: string
    cwd?: string
    platform?: string
    homeDir?: string
    workingDirs?: readonly string[]
  },
): PermissionResult {
  if (
    result.behavior !== 'ask' ||
    result.decisionReason?.type !== 'safetyCheck' ||
    result.decisionReason.circuitBreaker !== 'dangerousRemoval' ||
    result.decisionReason.classifierApprovable === true
  ) {
    return result
  }
  const check = evaluateWindowsGitBashAutoModeImplicitRm(command, {
    cwd: opts.cwd ?? getCwd(),
    mode: opts.mode,
    platform: opts.platform ?? getPlatform(),
    shell: 'bash',
    homeDir: opts.homeDir,
    workingDirs: opts.workingDirs,
  })
  if (!check.eligibleForAutoModeCheck) {
    return result
  }
  return {
    ...result,
    decisionReason: {
      ...result.decisionReason,
      classifierApprovable: true,
    },
  }
}

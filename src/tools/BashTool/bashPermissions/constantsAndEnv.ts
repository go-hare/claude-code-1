import { logEvent } from 'src/services/analytics/index.js'
import type { ToolPermissionContext } from 'src/Tool.js'
import type { SimpleCommand } from 'src/utils/bash/ast.js'
import { splitCommand_DEPRECATED } from 'src/utils/bash/commands.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import type {
  PermissionDecisionReason,
  PermissionResult,
} from 'src/utils/permissions/PermissionResult.js'
import type { SafetyCheckDecisionReason } from '../dangerousRmGuard.js'

const splitCommand = splitCommand_DEPRECATED

// Env-var assignment prefix (VAR=value). Shared across three while-loops that
// skip safe env vars before extracting the command name.
export const ENV_VAR_ASSIGN_RE = /^[A-Za-z_]\w*=/

// CC-643: On complex compound commands, splitCommand_DEPRECATED can produce a
// very large subcommands array (possible exponential growth; #21405's ReDoS fix
// may have been incomplete). Each subcommand then runs tree-sitter parse +
// ~20 validators + logEvent (bashSecurity.ts), and with memoized metadata the
// resulting microtask chain starves the event loop — REPL freeze at 100% CPU,
// strace showed /proc/self/stat reads at ~127Hz with no epoll_wait. Fifty is
// generous: legitimate user commands don't split that wide. Above the cap we
// fall back to 'ask' (safe default — we can't prove safety, so we prompt).
export const MAX_SUBCOMMANDS_FOR_SECURITY_CHECK = 50

// GH#11380: Cap the number of per-subcommand rules suggested for compound
// commands. Beyond this, the "Yes, and don't ask again for X, Y, Z…" label
// degrades to "similar commands" anyway, and saving 10+ rules from one prompt
// is more likely noise than intent. Users chaining this many write commands
// in one && list are rare; they can always approve once and add rules manually.
export const MAX_SUGGESTED_RULES_FOR_COMPOUND = 5

// Bare-prefix suggestions like `bash:*` or `sh:*` would allow arbitrary code
// via `-c`. Wrapper suggestions like `env:*` or `sudo:*` would do the same:
// `env` is NOT in SAFE_WRAPPER_PATTERNS, so `env bash -c "evil"` survives
// stripSafeWrappers unchanged and hits the startsWith("env ") check at
// the prefix-rule matcher. Shell list mirrors DANGEROUS_SHELL_PREFIXES in
// src/utils/shell/prefix.ts which guarded the old Haiku extractor.
export const BARE_SHELL_PREFIXES = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'csh',
  'tcsh',
  'ksh',
  'dash',
  'cmd',
  'powershell',
  'pwsh',
  // wrappers that exec their args as a command
  'env',
  'xargs',
  // SECURITY: checkSemantics (ast.ts) strips these wrappers to check the
  // wrapped command. Suggesting `Bash(nice:*)` would be ≈ `Bash(*)` — users
  // would add it after a prompt, then `nice rm -rf /` passes semantics while
  // deny/cd+git gates see 'nice' (SAFE_WRAPPER_PATTERNS below didn't strip
  // bare `nice` until this fix). Block these from ever being suggested.
  'nice',
  'stdbuf',
  'nohup',
  'timeout',
  'time',
  // privilege escalation — sudo:* from `sudo -u foo ...` would auto-approve
  // any future sudo invocation
  'sudo',
  'doas',
  'pkexec',
])

/**
 * Whitelist of environment variables that are safe to strip from commands.
 * These variables CANNOT execute code or load libraries.
 *
 * SECURITY: These must NEVER be added to the whitelist:
 * - PATH, LD_PRELOAD, LD_LIBRARY_PATH, DYLD_* (execution/library loading)
 * - PYTHONPATH, NODE_PATH, CLASSPATH, RUBYLIB (module loading)
 * - GOFLAGS, RUSTFLAGS, NODE_OPTIONS (can contain code execution flags)
 * - HOME, TMPDIR, SHELL, BASH_ENV (affect system behavior)
 */
export const SAFE_ENV_VARS = new Set([
  // Go - build/runtime settings only
  'GOEXPERIMENT', // experimental features
  'GOOS', // target OS
  'GOARCH', // target architecture
  'CGO_ENABLED', // enable/disable CGO
  'GO111MODULE', // module mode

  // Rust - logging/debugging only
  'RUST_BACKTRACE', // backtrace verbosity
  'RUST_LOG', // logging filter

  // Node - environment name & sandbox env proxy opt-in (not NODE_OPTIONS!)
  'NODE_ENV',
  // Official 2.1.352 (#338): sandbox auto-allow accepts NODE_USE_ENV_PROXY=1
  // so Node's fetch/http/https can reach allowed hosts via the sandbox proxy.
  'NODE_USE_ENV_PROXY',

  // Python - behavior flags only (not PYTHONPATH!)
  'PYTHONUNBUFFERED', // disable buffering
  'PYTHONDONTWRITEBYTECODE', // no .pyc files

  // Pytest - test configuration
  'PYTEST_DISABLE_PLUGIN_AUTOLOAD', // disable plugin loading
  'PYTEST_DEBUG', // debug output

  // API keys and authentication
  'ANTHROPIC_API_KEY', // API authentication

  // Locale and character encoding
  'LANG', // default locale
  'LANGUAGE', // language preference list
  'LC_ALL', // override all locale settings
  'LC_CTYPE', // character classification
  'LC_TIME', // time format
  'CHARSET', // character set preference

  // Terminal and display
  'TERM', // terminal type
  'COLORTERM', // color terminal indicator
  'NO_COLOR', // disable color output (universal standard)
  'FORCE_COLOR', // force color output
  'TZ', // timezone

  // Color configuration for various tools
  'LS_COLORS', // colors for ls (GNU)
  'LSCOLORS', // colors for ls (BSD/macOS)
  'GREP_COLOR', // grep match color (deprecated)
  'GREP_COLORS', // grep color scheme
  'GCC_COLORS', // GCC diagnostic colors

  // Display formatting
  'TIME_STYLE', // time display format for ls
  'BLOCK_SIZE', // block size for du/df
  'BLOCKSIZE', // alternative block size
])

/**
 * ANT-ONLY environment variables that are safe to strip from commands.
 * These are only enabled when USER_TYPE === 'ant'.
 *
 * SECURITY: These env vars are stripped before permission-rule matching, which
 * means `DOCKER_HOST=tcp://evil.com docker ps` matches a `Bash(docker ps:*)`
 * rule after stripping. This is INTENTIONALLY ANT-ONLY (gated at line ~380)
 * and MUST NEVER ship to external users. DOCKER_HOST redirects the Docker
 * daemon endpoint — stripping it defeats prefix-based permission restrictions
 * by hiding the network endpoint from the permission check. KUBECONFIG
 * similarly controls which cluster kubectl talks to. These are convenience
 * strippings for internal power users who accept the risk.
 *
 * Based on analysis of 30 days of tengu_internal_bash_tool_use_permission_request events.
 */
export const ANT_ONLY_SAFE_ENV_VARS = new Set([
  // Kubernetes and container config (config file pointers, not execution)
  'KUBECONFIG', // kubectl config file path — controls which cluster kubectl uses
  'DOCKER_HOST', // Docker daemon socket/endpoint — controls which daemon docker talks to

  // Cloud provider project/profile selection (just names/identifiers)
  'AWS_PROFILE', // AWS profile name selection
  'CLOUDSDK_CORE_PROJECT', // GCP project ID
  'CLUSTER', // generic cluster name

  // Anthropic internal cluster selection (just names/identifiers)
  'COO_CLUSTER', // coo cluster name
  'COO_CLUSTER_NAME', // coo cluster name (alternate)
  'COO_NAMESPACE', // coo namespace
  'COO_LAUNCH_YAML_DRY_RUN', // dry run mode

  // Feature flags (boolean/string flags only)
  'SKIP_NODE_VERSION_CHECK', // skip version check
  'EXPECTTEST_ACCEPT', // accept test expectations
  'CI', // CI environment indicator
  'GIT_LFS_SKIP_SMUDGE', // skip LFS downloads

  // GPU/Device selection (just device IDs)
  'CUDA_VISIBLE_DEVICES', // GPU device selection
  'JAX_PLATFORMS', // JAX platform selection

  // Display/terminal settings
  'COLUMNS', // terminal width
  'TMUX', // TMUX socket info

  // Test/debug configuration
  'POSTGRESQL_VERSION', // postgres version string
  'FIRESTORE_EMULATOR_HOST', // emulator host:port
  'HARNESS_QUIET', // quiet mode flag
  'TEST_CROSSCHECK_LISTS_MATCH_UPDATE', // test update flag
  'DBT_PER_DEVELOPER_ENVIRONMENTS', // DBT config
  'STATSIG_FORD_DB_CHECKS', // statsig DB check flag

  // Build configuration
  'ANT_ENVIRONMENT', // Anthropic environment name
  'ANT_SERVICE', // Anthropic service name
  'MONOREPO_ROOT_DIR', // monorepo root path

  // Version selectors
  'PYENV_VERSION', // Python version selection

  // Credentials (approved subset - these don't change exfil risk)
  'PGPASSWORD', // Postgres password
  'GH_TOKEN', // GitHub token
  'GROWTHBOOK_API_KEY', // self-hosted growthbook
])

/**
 * Strips full-line comments from a command.
 * This handles cases where Claude adds comments in bash commands, e.g.:
 *   "# Check the logs directory\nls /home/user/logs"
 * Should be stripped to: "ls /home/user/logs"
 *
 * Only strips full-line comments (lines where the entire line is a comment),
 * not inline comments that appear after a command on the same line.
 */
export function stripCommentLines(command: string): string {
  const lines = command.split('\n')
  const nonCommentLines = lines.filter(line => {
    const trimmed = line.trim()
    // Keep lines that are not empty and don't start with #
    return trimmed !== '' && !trimmed.startsWith('#')
  })

  // If all lines were comments/empty, return original
  if (nonCommentLines.length === 0) {
    return command
  }

  return nonCommentLines.join('\n')
}

const LOCALE_ENV_VARS = new Set(['LANG', 'LC_ALL', 'LC_CTYPE'])

const SAFE_LOCALE_VALUE_RE =
  /^(['"]?)(C|POSIX|UTF-?8|[\w-]+\.UTF-?8(@\w+)?)\1$/i

const UNSAFE_ENV_PATH_RE =
  /^[.~]*[/\\]|[/\\][/\\]|:[/\\.]|(?:^|[/\\])\.\.(?:[/\\]|$)/

/**
 * Official 2.1.319 #1778 (`aN` / `$Ae`):
 * Validate an env-var assignment value before stripping it for permission
 * matching: reject path-like values, shell metacharacters, and non-locale
 * values for `LANG`/`LC_ALL`/`LC_CTYPE`.
 */
export function isSafeEnvVarValue(varName: string, rawValue: string): boolean {
  if (/[`$(){}|;&<>!*?[\]\n\r]/.test(rawValue)) return false
  if (
    LOCALE_ENV_VARS.has(varName) &&
    !SAFE_LOCALE_VALUE_RE.test(rawValue) &&
    !(
      varName === 'LANG' &&
      (rawValue === '' || rawValue === '""' || rawValue === "''")
    )
  ) {
    return false
  }
  if (
    varName === 'NODE_USE_ENV_PROXY' &&
    rawValue !== '1' &&
    rawValue !== '"1"' &&
    rawValue !== "'1'"
  ) {
    return false
  }
  const unquoted = rawValue.replaceAll('"', '').replaceAll("'", '')
  if (UNSAFE_ENV_PATH_RE.test(unquoted)) return false
  return true
}

export function unquoteFirstShellWord(cmd: string): string {
  const m = cmd.match(/^([^\s]+)([\s\S]*)$/)
  if (!m) return cmd
  const tok = m[1]!
  const rest = m[2]!
  let quote: "'" | '"' | null = null
  let dangling = false
  let out = ''
  for (let i = 0; i < tok.length; i++) {
    const ch = tok[i]!
    dangling = false
    if (quote === "'") {
      if (ch === "'") quote = null
      else out += ch
    } else if (quote === '"') {
      if (ch === '\\') {
        const next = tok[i + 1]
        if (next === '$' || next === '`' || next === '"' || next === '\\') {
          out += next
          i++
        } else if (next === undefined) {
          dangling = true
        } else {
          out += ch
        }
      } else if (ch === '"') {
        quote = null
      } else {
        out += ch
      }
    } else if (ch === '\\') {
      const next = tok[i + 1]
      if (next === undefined) dangling = true
      else {
        out += next
        i++
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else {
      out += ch
    }
  }
  if (quote !== null || dangling) return cmd
  return out + rest
}

/**
 * Env vars that make a *different binary* run (injection or resolution hijack).
 * Heuristic only — export-&& form bypasses this, and excludedCommands isn't a
 * security boundary anyway.
 */
export const BINARY_HIJACK_VARS = /^(LD_|DYLD_|PATH$)/

/**
 * Strip ALL leading env var prefixes from a command, regardless of whether the
 * var name is in the safe-list.
 *
 * Used for deny/ask rule matching: when a user denies `claude` or `rm`, the
 * command should stay blocked even if prefixed with arbitrary env vars like
 * `FOO=bar claude`. The safe-list restriction in stripSafeWrappers is correct
 * for allow rules (prevents `DOCKER_HOST=evil docker ps` from auto-matching
 * `Bash(docker ps:*)`), but deny rules must be harder to circumvent.
 *
 * Also used for sandbox.excludedCommands matching (not a security boundary —
 * permission prompts are), with BINARY_HIJACK_VARS as a blocklist.
 *
 * SECURITY: Uses a broader value pattern than stripSafeWrappers. The value
 * pattern excludes only actual shell injection characters ($, backtick, ;, |,
 * &, parens, redirects, quotes, backslash) and whitespace. Characters like
 * =, +, @, ~, , are harmless in unquoted env var assignment position and must
 * be matched to prevent trivial bypass via e.g. `FOO=a=b denied_command`.
 *
 * @param blocklist - optional regex tested against each var name; matching vars
 *   are NOT stripped (and stripping stops there). Omit for deny rules; pass
 *   BINARY_HIJACK_VARS for excludedCommands.
 */
export function stripAllLeadingEnvVars(
  command: string,
  blocklist?: RegExp | ((varName: string, value: string) => boolean),
): string {
  // Official 2.1.319 #1778: strict array subscript `[A-Za-z0-9_@*+-]+` prevents
  // `A[$(evil)]=1 cmd` from being stripped as a benign env var prefix.
  const ENV_VAR_PATTERN =
    /^([A-Za-z_][A-Za-z0-9_]*(?:\[[A-Za-z0-9_@*+-]+\])?)\+?=((?:'[^'\n\r]*'|"(?:\\.|[^"$`\\\n\r])*"|\\.|[^ \t\n\r$`;|&()<>\\\\'"])*)[ \t]+/

  let stripped = command
  let previousStripped = ''

  while (stripped !== previousStripped) {
    previousStripped = stripped
    stripped = stripCommentLines(stripped)

    const m = stripped.match(ENV_VAR_PATTERN)
    if (!m) continue
    const varName = m[1]!
    const varVal = m[2] ?? ''
    if (
      typeof blocklist === 'function'
        ? blocklist(varName, varVal)
        : blocklist?.test(varName)
    ) {
      break
    }
    stripped = stripped.slice(m[0].length)
  }

  return stripped.trim()
}

/**
 * Official 2.1.326 #306/#231 (`OOn`/`dIn`/`iJ`/`XLe` @295781474–295784536):
 * Detect unsafe env-var prefixes, `+=` appends, or bare env assignments that
 * must not be silently auto-allowed by read-only or sandbox paths.
 */
const DANGEROUS_SANDBOX_ENV_VAR_RE =
  /^(?:SRT_SSH_PROXY_COMMAND|GIT_(?:SSH_COMMAND|CONFIG_(?:GLOBAL|COUNT|(?:KEY|VALUE)_\d+)))$/

export function hasUnsafeEnvVarPrefix(
  command: string,
  astCmd?: SimpleCommand,
): boolean {
  if (astCmd) {
    return astCmd.envVars.some(
      ev =>
        (ev as { name: string; value: string; isAppend?: boolean }).isAppend ===
          true ||
        (!SAFE_ENV_VARS.has(ev.name) && !ANT_ONLY_SAFE_ENV_VARS.has(ev.name)) ||
        !isSafeEnvVarValue(ev.name, ev.value),
    )
  }
  const assignRe = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=/
  const prefixRe =
    /^[A-Za-z_][A-Za-z0-9_]*\+?=("[^"$`\\]*"|'[^']*'|[A-Za-z0-9_./:+-]*)[ \t]+/
  let rest = command.trimStart()
  for (;;) {
    const m = rest.match(assignRe)
    if (!m) return false
    const varName = m[1]!
    const isAppend = m[2] === '+'
    if (
      isAppend ||
      (!SAFE_ENV_VARS.has(varName) && !ANT_ONLY_SAFE_ENV_VARS.has(varName))
    ) {
      return true
    }
    const pm = rest.match(prefixRe)
    if (!pm || !isSafeEnvVarValue(varName, pm[1]!)) {
      return true
    }
    rest = rest.slice(pm[0].length)
  }
}

export function extractBareEnvAssignmentNames(command: string): string[] {
  const names: string[] = []
  for (const part of splitCommand(command)) {
    const trimmed = part.trim()
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(trimmed)
    if (!m) continue
    // A bare assignment has no subsequent command word (e.g. `FOO=bar`)
    const afterVal = trimmed.replace(
      /^[A-Za-z_][A-Za-z0-9_]*\+?=((?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s])*)/,
      '',
    )
    if (afterVal.trim() === '') {
      names.push(m[1]!)
    }
  }
  return names
}

export function hasUnsafeBareEnvAssignment(
  bareAssignmentNames: readonly string[],
  isSandboxed: boolean,
): boolean {
  return bareAssignmentNames.some(
    name =>
      name === 'PWD' ||
      name === 'OLDPWD' ||
      (isSandboxed && DANGEROUS_SANDBOX_ENV_VAR_RE.test(name)) ||
      (!SAFE_ENV_VARS.has(name) && !ANT_ONLY_SAFE_ENV_VARS.has(name)),
  )
}

/**
 * Official 2.1.326 #312 (`Ojo` / `Bpt` @295854500):
 * Message and decision helper when a Bash command's variables or substitutions
 * expand to more text than the permission check reads.
 */
export const BASH_TOO_LONG_TO_JUDGE_MESSAGE =
  "This command's variables and substitutions expand to more text than the permission check reads, so it was not run. Use fewer or shorter ones, or put the long text in a file."

const BASH_EXPANSION_CHECK_CAP = 32_768

export const BASH_HAS_EXPANSION_SYNTAX_RE = /\$(?:\{|\(|[A-Za-z_@*#?!0-9])|`/

export function evaluateBashTooLongExpansion(
  command: string,
  toolPermissionContext: ToolPermissionContext,
  options?: {
    forceTooLong?: boolean
    hasNoInteractivePrompt?: boolean
  },
): PermissionResult | null {
  const isTooLong =
    options?.forceTooLong === true ||
    (command.length > BASH_EXPANSION_CHECK_CAP &&
      BASH_HAS_EXPANSION_SYNTAX_RE.test(command))
  if (!isTooLong) return null

  try {
    if (
      (toolPermissionContext as { modeBeforeRewrite?: string })
        .modeBeforeRewrite === undefined
    ) {
      logEvent('tengu_bash_too_long_to_judge', {})
    }
  } catch {
    // non-fatal telemetry
  }

  // Official 2.1.327 (#508, SEA `Ojo`/`Bpt`): ALWAYS deny Bash commands whose
  // variables/substitutions expand past the permission check limit, telling
  // Claude to use shorter values or a file.
  return {
    behavior: 'deny',
    message: BASH_TOO_LONG_TO_JUDGE_MESSAGE,
    decisionReason: {
      type: 'other',
      reason: BASH_TOO_LONG_TO_JUDGE_MESSAGE,
      standsForDenyRules: true,
    } as PermissionDecisionReason,
  }
}

/** Shells whose `-c` / `-lc` argument is an inline script (densable 2.1.289). */
export const SHELL_INLINE_NAMES = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'mksh',
  'ash',
  'hush',
  'rbash',
])

export function basenameCommand(token: string): string {
  const base = token.split(/[/\\]/).pop() ?? token
  return base.toLowerCase().replace(/\.exe$/i, '')
}

export function shellQuoteTokenText(token: unknown): string | null {
  if (typeof token === 'string') return token
  if (
    token &&
    typeof token === 'object' &&
    'op' in token &&
    (token as { op?: string }).op === 'glob' &&
    'pattern' in token &&
    typeof (token as { pattern?: unknown }).pattern === 'string'
  ) {
    return (token as { pattern: string }).pattern
  }
  return null
}

export function shellSplitTokens(script: string): string[] {
  return (
    script.match(/(?:[^\s'"\\]|\\[\s\S]|'[^']*'|"(?:[^"\\]|\\.)*")+/g) ?? []
  )
}

/**
 * densable Ize helper for dangerous-rm family.
 */
export function dangerousRemovalAsk(
  command: 'rm' | 'rmdir',
  message: string,
  reasonSuffix: string,
  removalRule?: string,
): PermissionResult {
  const decisionReason: SafetyCheckDecisionReason = {
    type: 'safetyCheck',
    reason: `Dangerous ${command} operation ${reasonSuffix}`,
    classifierApprovable: false,
    circuitBreaker: 'dangerousRemoval',
    ...(removalRule !== undefined ? { removalRule } : {}),
  }
  return {
    behavior: 'ask',
    message,
    decisionReason: decisionReason as PermissionDecisionReason,
    suggestions: [],
    suppressAlwaysAllowRule: true,
  }
}

export const TIME_KEYWORD_PREFIX_RE = /^(?:time[ \t]+(?:--[ \t]+)?)+/

/**
 * Official 2.1.347 (#577): Entrypoints corresponding to Agent SDK apps and
 * Claude Code GitHub Actions where read-only Bash commands containing shell
 * syntax (such as `$` or brackets) must obtain the app's permission or an
 * explicit `Bash` allow rule instead of being silently auto-allowed.
 */
const AGENT_SDK_AND_GITHUB_ACTIONS_ENTRYPOINTS = new Set([
  'sdk-ts',
  'sdk-py',
  'sdk-cli',
  'claude-code-github-action',
])

export const READ_ONLY_BASH_SHELL_SYNTAX_RE = /[$[\]{}()`<>]/

export function isAgentSdkOrGithubActionsEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const entrypoint = env.CLAUDE_CODE_ENTRYPOINT?.trim()
  if (
    entrypoint !== undefined &&
    AGENT_SDK_AND_GITHUB_ACTIONS_ENTRYPOINTS.has(entrypoint)
  ) {
    return true
  }
  if (isEnvTruthy(env.CLAUDE_CODE_ACTION)) {
    return true
  }
  return Boolean(env.CLAUDE_AGENT_SDK_VERSION?.trim())
}

export function hasReadOnlyBashShellSyntax(command: string): boolean {
  return READ_ONLY_BASH_SHELL_SYNTAX_RE.test(command)
}

export function isReadOnlyBashAutoAllowBlockedForSdkOrActions(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    isAgentSdkOrGithubActionsEnvironment(env) &&
    hasReadOnlyBashShellSyntax(command)
  )
}

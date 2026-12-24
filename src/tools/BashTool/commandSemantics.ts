/**
 * Command semantics configuration for interpreting exit codes in different contexts.
 *
 * Many commands use exit codes to convey information other than just success/failure.
 * For example, grep returns 1 when no matches are found, which is not an error condition.
 */

import { getParserModule, type TsNode } from 'src/utils/bash/bashParser.js'
import { splitCommand_DEPRECATED } from 'src/utils/bash/commands.js'

export type CommandSemantic = (
  exitCode: number,
  stdout: string,
  stderr: string,
) => {
  isError: boolean
  message?: string
}

/**
 * Default semantic: treat only 0 as success, everything else as error
 */
const DEFAULT_SEMANTIC: CommandSemantic = (exitCode, _stdout, _stderr) => ({
  isError: exitCode !== 0,
  message:
    exitCode !== 0 ? `Command failed with exit code ${exitCode}` : undefined,
})

const exitCode1Semantic =
  (message: string): CommandSemantic =>
  (exitCode, _stdout, _stderr) => ({
    isError: exitCode >= 2,
    message: exitCode === 1 ? message : undefined,
  })

/**
 * Command-specific semantics (aligned with 2.1.334 `K6i`)
 */
const COMMAND_SEMANTICS: Map<string, CommandSemantic> = new Map([
  // grep / rg / egrep / fgrep: 0=matches found, 1=no matches, 2+=error
  ['grep', exitCode1Semantic('No matches found')],
  ['rg', exitCode1Semantic('No matches found')],
  ['egrep', exitCode1Semantic('No matches found')],
  ['fgrep', exitCode1Semantic('No matches found')],

  // find: 0=success, 1=partial success (some dirs inaccessible), 2+=error
  ['find', exitCode1Semantic('Some directories were inaccessible')],

  // diff: 0=no differences, 1=differences found, 2+=error
  ['diff', exitCode1Semantic('Files differ')],

  // test/[: 0=condition true, 1=condition false, 2+=error
  ['test', exitCode1Semantic('Condition is false')],
  ['[', exitCode1Semantic('Condition is false')],
])

const CONTAINER_TYPES = new Set(['program', 'list', 'pipeline'])
const OPERATOR_TYPES = new Set(['&&', '||', '|', ';', '&', '|&', '\n'])
const CONTROL_OVERRIDE_CMDS = new Set(['exec', 'exit', 'set', 'setopt', 'trap'])
const ALLOWED_HEREDOC_CHILDREN = new Set([
  '<<',
  '<<-',
  'heredoc_start',
  'heredoc_body',
  'heredoc_end',
  'file_redirect',
])
const LEADING_ENV_ASSIGNMENTS_RE = /^(?:[A-Za-z_]\w*=[^\s"'`$\\()<>]*[ \t]+)+/
const MAX_PARSE_TIMEOUT_MS = 200

function hasControlOverrideOrMalformedHeredoc(node: TsNode): boolean {
  switch (node.type) {
    case 'command':
      if (
        node.children.some(
          c =>
            c.text.length <= 16 &&
            CONTROL_OVERRIDE_CMDS.has(c.text.replace(/[\\'"]/g, '')),
        )
      ) {
        return true
      }
      break
    case 'heredoc_redirect':
      if (node.children.some(c => !ALLOWED_HEREDOC_CHILDREN.has(c.type))) {
        return true
      }
      break
    case 'heredoc_body':
      if (node.text.endsWith('\\\n')) {
        return true
      }
      break
  }
  return node.children.some(hasControlOverrideOrMalformedHeredoc)
}

function hasErrorNode(node: TsNode): boolean {
  if (node.type === 'ERROR') return true
  if (node.type === 'heredoc_redirect') {
    if (!node.children.some(c => c.type === 'heredoc_body')) return true
  }
  if (node.type === 'heredoc_start' && node.text.includes('$')) return true
  return node.children.some(hasErrorNode)
}

/**
 * Official 2.1.334 `G(e)` — walk AST down to the last executed leaf command
 * and track whether it is gated behind an `&&` list operator.
 */
function findLastLeafCommand(root: TsNode): {
  leaf: TsNode | undefined
  isAndGated: boolean
} {
  let isAndGated = false
  let cur: TsNode | undefined = root
  while (
    cur !== undefined &&
    (CONTAINER_TYPES.has(cur.type) || cur.type === 'redirected_statement')
  ) {
    let idx = -1
    for (let i = cur.children.length - 1; i >= 0; i--) {
      const child = cur.children[i]!
      if (
        !OPERATOR_TYPES.has(child.type) &&
        child.type !== 'comment' &&
        !child.type.endsWith('_redirect')
      ) {
        idx = i
        break
      }
    }
    if (
      cur.type === 'list' &&
      idx > 0 &&
      cur.children[idx - 1]?.type === '&&'
    ) {
      isAndGated = true
    }
    cur = idx >= 0 ? cur.children[idx] : undefined
  }
  return { leaf: cur, isAndGated }
}

/**
 * Official 2.1.334 `nei(e)` — safely parse the command to confirm the last
 * segment is the actual final command and is NOT gated behind `&&`.
 */
function extractVerifiedFinalCommand(
  command: string,
): { text: string } | { unknown: 'not_parsed' | 'may_be_another' } {
  try {
    const parser = getParserModule()
    const root = parser?.parse(command, MAX_PARSE_TIMEOUT_MS)
    if (!root || root.type !== 'program' || hasErrorNode(root)) {
      return { unknown: 'not_parsed' }
    }
    const { leaf, isAndGated } = findLastLeafCommand(root)
    if (
      leaf === undefined ||
      isAndGated ||
      hasControlOverrideOrMalformedHeredoc(root)
    ) {
      return { unknown: 'may_be_another' }
    }
    return { text: leaf.text }
  } catch (err) {
    if (err instanceof RangeError) {
      return { unknown: 'not_parsed' }
    }
    throw err
  }
}

/**
 * Official 2.1.334 `Bnr(e)` (#508) — extract the final command segment and
 * strip leading `VAR=val` env assignments (e.g. `LC_ALL=C grep ...`), EXCEPT
 * when the command is preceded by `&&` (or cannot be verified via AST).
 */
function extractLastSegmentWithEnvStripped(command: string): string {
  const segments = splitCommand_DEPRECATED(command)
  const rawLast = segments.at(-1) || command
  const trimmed = rawLast.trim()
  const stripped = trimmed.replace(LEADING_ENV_ASSIGNMENTS_RE, '')
  if (stripped === trimmed) {
    return trimmed
  }
  const verified = extractVerifiedFinalCommand(command)
  return 'text' in verified && verified.text.trim() === trimmed
    ? stripped
    : trimmed
}

/** Official 2.1.334 `L5t(argv)` — extract git subcommand skipping leading flags. */
function extractGitSubcommand(argv: readonly string[]): string | undefined {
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
 * Extract just the command name (first word) from a single command string.
 */
function extractBaseCommand(command: string): string {
  return command.trim().split(/\s+/, 1)[0] || ''
}

/**
 * Get the semantic interpretation for a command (2.1.334 `D5t`).
 */
function getCommandSemantic(command: string): CommandSemantic {
  const lastSegment = extractLastSegmentWithEnvStripped(command)
  const baseCommand = extractBaseCommand(lastSegment)
  if (baseCommand === 'git') {
    const subcommand = extractGitSubcommand(lastSegment.split(/\s+/))
    if (subcommand === 'diff' || subcommand === 'grep') {
      return exitCode1Semantic(
        subcommand === 'grep' ? 'No matches found' : 'Files differ',
      )
    }
  }
  const semantic = COMMAND_SEMANTICS.get(baseCommand)
  return semantic !== undefined ? semantic : DEFAULT_SEMANTIC
}

export type InterpretCommandOptions = {
  /** True when the process was terminated via signal/abort/kill. */
  killed?: boolean
  /** Signal that terminated the process (e.g. 'SIGKILL', 'SIGTERM'). */
  signal?: NodeJS.Signals | string | null
  /** True when the command was interrupted. */
  interrupted?: boolean
  /** True when running inside a cloud remote session (`CLAUDE_CODE_REMOTE`). */
  isRemote?: boolean
}

const CLOUD_EGRESS_PROXY_DENIED_RE =
  /(?:received http code 40[37] from proxy after connect|proxy tunnel failed|40[37]\s+forbidden[^\n]*proxy|x-proxy-error|proxy_denied|tunnel connection failed:\s*40[37])/i

/**
 * Official 2.1.341 (#244): surface a clear cloud egress-proxy guidance message
 * when a shell command fails because the cloud sandbox proxy blocked an
 * outbound host (HTTP 403/407 CONNECT tunnel or proxy_denied).
 */
export function detectCloudEgressProxyDenial(
  exitCode: number,
  stdout: string,
  stderr: string,
  isRemote: boolean = Boolean(process.env.CLAUDE_CODE_REMOTE),
): string | undefined {
  if (exitCode === 0 || !isRemote) return undefined
  const combined = stderr ? `${stderr}\n${stdout}` : stdout
  if (!combined || !CLOUD_EGRESS_PROXY_DENIED_RE.test(combined)) {
    return undefined
  }
  return 'Outbound network request blocked by the cloud environment egress proxy (HTTP 403/proxy_denied). Add the destination domain to network_allowed_domains if access is intended.'
}

const ALREADY_USES_NODE_ENV_PROXY_RE =
  /(?:^|[\s;&|(])(?:NODE_USE_ENV_PROXY=1\b|[^|\n]*--use-env-proxy\b)/
const NODE_COMMAND_OR_STACK_RE =
  /(?:^|[\s;&|(])(?:node|npm|npx|tsx|ts-node|vitest|jest|pnpm|yarn|next|vite)\b|node:internal\/|node:(?:http|https)|undici|TypeError:\s*fetch failed|UND_ERR_/i
const NODE_SANDBOX_NETWORK_ERR_RE =
  /(?:TypeError:\s*fetch failed|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|ERR_SOCKET_CONNECTION_TIMEOUT|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|EPERM\b[^\n]*(?:connect|socket|fetch|https?)|EACCES\b[^\n]*(?:connect|socket|fetch|https?)|getaddrinfo\s+(?:ENOTFOUND|EAI_AGAIN)|connect\s+(?:ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EPERM|EACCES))/i

/**
 * Official 2.1.352 (#338): Guidance appended when a Node.js program using
 * built-in `fetch`/`http`/`https` fails to reach an allowed host inside the
 * macOS/Linux sandbox because Node skips the sandbox proxy without
 * `NODE_USE_ENV_PROXY=1`.
 */
export const NODE_USE_ENV_PROXY_SANDBOX_HINT =
  "If a Node.js program in this sandbox hit that network error: Node's built-in fetch, http and https skip the sandbox's proxy by default, so they cannot reach even allowed hosts. If the output shows that earlier steps took effect (a commit, a version bump, a database write), rerunning the command would do them twice: read the script first and repeat only the failed step. Otherwise, if the request is needed, rerun it in the sandbox with NODE_USE_ENV_PROXY=1 in front of the program (needs Node 22.21+ or 24.5+). Do not retry a host that the sandbox or the user refused. Leave the variable off other commands: it does not help database clients, and it can misroute requests to local servers."

/**
 * Official 2.1.352 (#338): Detect Node.js `fetch`/`http`/`https` network
 * failures in the macOS/Linux sandbox where `NODE_USE_ENV_PROXY=1` was not set
 * and the failure was not caused by a proxy-refused host.
 */
export function getNodeEnvProxySandboxHint(
  command: string,
  output: string,
  opts: {
    platform?: string
    sandboxEnabled?: boolean
    hasBlockedHost?: boolean
  } = {},
): string | undefined {
  const {
    platform = process.platform,
    sandboxEnabled = true,
    hasBlockedHost = false,
  } = opts
  if (!sandboxEnabled || hasBlockedHost) return undefined
  if (
    platform !== 'darwin' &&
    platform !== 'macos' &&
    platform !== 'linux' &&
    platform !== 'wsl'
  ) {
    return undefined
  }
  if (ALREADY_USES_NODE_ENV_PROXY_RE.test(command)) return undefined
  if (!output) return undefined
  if (!NODE_SANDBOX_NETWORK_ERR_RE.test(output)) return undefined
  if (
    !NODE_COMMAND_OR_STACK_RE.test(command) &&
    !NODE_COMMAND_OR_STACK_RE.test(output)
  ) {
    return undefined
  }
  return NODE_USE_ENV_PROXY_SANDBOX_HINT
}

const PIPED_XCODE_TEST_RE =
  /\bxcodebuild\b[^|\n]*(?:\btest\b|\btest-without-building\b)[^|\n]*\|/i
const PIPED_SWIFT_TEST_RE = /\bswift\s+test\b[^|\n]*\|/i
const PIPED_GRADLE_TEST_RE =
  /(?:^|[\s;&(])(?:\.\/)?gradlew?(?:\.bat)?\b[^|\n]*(?:\btest\w*\b|\bcheck\b|\bconnected\w*Test\b|\bconnectedCheck\b|\bverify\b)[^|\n]*\|/i

const XCODE_TEST_FAILURE_RE =
  /\*\*\s*TEST(?:\s+EXECUTE)?\s+FAILED\s*\*\*|Test Suite\s+['"][^'"]+['"]\s+failed at|Failing tests:|Executed\s+\d+\s+tests?,\s+with\s+[1-9]\d*\s+failures?/i
const SWIFT_TEST_FAILURE_RE =
  /Test Suite\s+['"][^'"]+['"]\s+failed at|Test run with\s+\d+\s+tests?[^\n]*failed|✘\s+Test\b[^\n]*failed|Executed\s+\d+\s+tests?,\s+with\s+[1-9]\d*\s+failures?/i
const GRADLE_TEST_FAILURE_RE =
  /\bBUILD FAILED\b|FAILURE:\s+Build failed with an exception|There were failing tests\.|Task\s+:[^\s]*test[^\s]*\s+FAILED/i

/**
 * Official 2.1.341 (#220): detect failed Xcode (`xcodebuild test`), Swift
 * (`swift test`), and Android Gradle (`gradle`/`./gradlew` test) runs whose
 * non-zero exit code was masked by a downstream pipe (e.g. `| tee`, `| tail`,
 * `| xcpretty`).
 */
export function detectHiddenPipedTestFailure(
  command: string,
  exitCode: number,
  stdout: string,
  stderr: string,
): 'tests' | undefined {
  if (exitCode !== 0 || !command.includes('|')) {
    return undefined
  }
  const combined = stderr ? `${stdout}\n${stderr}` : stdout
  if (!combined) return undefined
  if (
    PIPED_XCODE_TEST_RE.test(command) &&
    XCODE_TEST_FAILURE_RE.test(combined)
  ) {
    return 'tests'
  }
  if (
    PIPED_SWIFT_TEST_RE.test(command) &&
    SWIFT_TEST_FAILURE_RE.test(combined)
  ) {
    return 'tests'
  }
  if (
    PIPED_GRADLE_TEST_RE.test(command) &&
    GRADLE_TEST_FAILURE_RE.test(combined)
  ) {
    return 'tests'
  }
  return undefined
}

/**
 * Interpret command result based on semantic rules
 */
export function interpretCommandResult(
  command: string,
  exitCode: number,
  stdout: string,
  stderr: string,
  options?: InterpretCommandOptions,
): {
  isError: boolean
  message?: string
  hiddenRunFailure?: 'tests' | 'other'
} {
  // Official 2.1.340 (#146): a command terminated by a signal or killed/aborted
  // (including POSIX 128+signal exit codes) must NEVER be mapped to a benign
  // exitCode1Semantic like "No matches found" (grep) or "Files differ" (diff).
  const wasKilled =
    options?.killed === true ||
    options?.interrupted === true ||
    (options?.signal !== undefined && options?.signal !== null) ||
    exitCode >= 128
  if (wasKilled && exitCode !== 0) {
    return {
      isError: true,
      message: options?.signal
        ? `Command terminated by signal ${options.signal}`
        : `Command failed with exit code ${exitCode}`,
    }
  }

  // Official 2.1.341 (#220): detect failed piped Xcode/Swift/Gradle test runs.
  const hiddenFailure = detectHiddenPipedTestFailure(
    command,
    exitCode,
    stdout,
    stderr,
  )
  if (hiddenFailure) {
    return {
      isError: true,
      message: 'Test run failed (exit code was masked by a downstream pipe)',
      hiddenRunFailure: hiddenFailure,
    }
  }

  // Official 2.1.341 (#244): surface cloud egress proxy 403/CONNECT denial hint.
  const egressDenial = detectCloudEgressProxyDenial(
    exitCode,
    stdout,
    stderr,
    options?.isRemote,
  )
  if (egressDenial) {
    return {
      isError: true,
      message: egressDenial,
    }
  }

  const semantic = getCommandSemantic(command)
  const result = semantic(exitCode, stdout, stderr)

  return {
    isError: result.isError,
    message: result.message,
  }
}

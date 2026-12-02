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

/**
 * Interpret command result based on semantic rules
 */
export function interpretCommandResult(
  command: string,
  exitCode: number,
  stdout: string,
  stderr: string,
): {
  isError: boolean
  message?: string
} {
  const semantic = getCommandSemantic(command)
  const result = semantic(exitCode, stdout, stderr)

  return {
    isError: result.isError,
    message: result.message,
  }
}

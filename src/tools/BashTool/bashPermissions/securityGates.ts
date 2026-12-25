import type { ToolPermissionContext, ToolUseContext } from 'src/Tool.js'
import type {
  ParseForSecurityResult,
  SimpleCommand,
} from 'src/utils/bash/ast.js'
import { splitCommand_DEPRECATED } from 'src/utils/bash/commands.js'
import {
  PARSE_ABORTED,
  parseCommandRaw,
  type Node,
} from 'src/utils/bash/parser.js'
import { tryParseShellCommand } from 'src/utils/bash/shellQuote.js'
import { homedir } from 'os'
import { join, resolve as resolvePath } from 'path'
import { getCwd } from 'src/utils/cwd.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { AbortError } from 'src/utils/errors.js'
import { getFsImplementation } from 'src/utils/fsOperations.js'
import { expandTilde } from 'src/utils/permissions/pathValidation.js'
import {
  classifyBashCommand,
  getBashPromptAskDescriptions,
  getBashPromptDenyDescriptions,
  isClassifierPermissionsEnabled,
} from 'src/utils/permissions/bashClassifier.js'
import {
  isOutsideReadsBlockedReason,
  isStdinCodeInterpreterArgv,
} from 'src/utils/permissions/outsideReads.js'
import type {
  PermissionDecisionReason,
  PermissionResult,
} from 'src/utils/permissions/PermissionResult.js'
import type { PermissionRule } from 'src/utils/permissions/PermissionRule.js'
import { permissionRuleValueFromString } from 'src/utils/permissions/permissionRuleParser.js'
import {
  createPermissionRequestMessage,
  getRuleByContentsForToolName,
} from 'src/utils/permissions/permissions.js'
import {
  getSandboxFilesystemAskPaths,
  matchSandboxFilesystemAskPath,
  SandboxManager,
} from 'src/utils/sandbox/sandbox-adapter.js'
import {
  checkPathConstraints,
  validateOutputRedirections,
} from '../pathValidation.js'
import { commandWritesToGitInternalPaths } from '../readOnlyValidation.js'
import { shouldUseSandbox } from '../shouldUseSandbox.js'
import { BASH_TOOL_NAME } from '../toolName.js'
import type { BashToolInput } from '../types.js'
import {
  basenameCommand,
  dangerousRemovalAsk,
  extractBareEnvAssignmentNames,
  hasUnsafeBareEnvAssignment,
  hasUnsafeEnvVarPrefix,
} from './constantsAndEnv.js'
import {
  argvTokensForDeny,
  commandHasAnyCd,
  isNormalizedCdCommand,
  isNormalizedGitCommand,
  stripShellControlPrefixesForDeny,
  stripWrappersFromArgv,
  suggestionForExactCommand,
} from './wrapperStripping.js'
import {
  bashToolCheckExactMatchPermission,
  matchingRulesForInput,
} from './ruleMatching.js'

const splitCommand = splitCommand_DEPRECATED

function extractArgvBeforeRedirect(segment: string): string[] {
  const firstLine = segment.split(/\r?\n/, 1)[0] ?? ''
  const parsed = tryParseShellCommand(firstLine)
  if (parsed.success) {
    const argv: string[] = []
    for (const tok of parsed.tokens) {
      if (typeof tok !== 'string') break
      argv.push(tok)
    }
    if (argv.length > 0) return argv
  }
  return firstLine
    .replace(/<<<?[\s\S]*$/, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
}

export function hasLegacyStdinCodeInterpreter(command: string): boolean {
  const hasHeredocOrHereString = /<<</.test(command) || /<<(?!<)/.test(command)
  const hasPipe = command.includes('|')
  if (!hasHeredocOrHereString && !hasPipe) return false
  const subs = splitCommand(command)
  return subs.some((seg, idx) => {
    const segHasHeredoc = /<<</.test(seg) || /<<(?!<)/.test(seg)
    const receivesStdin = segHasHeredoc || (idx > 0 && hasPipe)
    if (!receivesStdin) return false
    return isStdinCodeInterpreterArgv(extractArgvBeforeRedirect(seg))
  })
}

/**
 * Official 2.1.327 (#478, SEA `fpe`): build the refusal/ask decision when the
 * dangerous `rm` check cannot parse a shell command. When the command contains
 * no `rm`/`rmdir`, tell Claude that harmless commands that delete nothing can
 * be resent in plain syntax (while anything deleting files still needs the user).
 */
export function buildUnparsedDangerousRmAsk(
  commandText: string,
  unparsedLineText?: string,
  opts?: { alsoOutsideReadsBlocked?: boolean },
): PermissionResult {
  const texts =
    unparsedLineText !== undefined
      ? [unparsedLineText, commandText]
      : [commandText]
  const mentionsRm = texts.some(t => /\brm(?:dir)?\b/i.test(t))
  if (mentionsRm) {
    const res = dangerousRemovalAsk(
      'rm',
      'This command could not be checked for dangerous rm operations: the shell may read it differently than it was parsed. This requires explicit approval.',
      'not ruled out — the shell may read this command differently than it was parsed',
    )
    if (
      opts?.alsoOutsideReadsBlocked &&
      res.behavior === 'ask' &&
      res.decisionReason?.type === 'safetyCheck'
    ) {
      return {
        ...res,
        decisionReason: {
          ...res.decisionReason,
          also: ['outsideReadsBlocked'],
        } as PermissionDecisionReason,
      }
    }
    return res
  }
  const lead =
    "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal."
  return {
    behavior: 'ask',
    message: `${lead} This requires explicit approval. A command that deletes nothing can be sent again in plain syntax that bash and zsh both read, and that is not a workaround. A command that deletes anything, by rm or any other means, needs the user: do not send that part again.`,
    decisionReason: {
      type: 'safetyCheck',
      reason: `${lead} Read the command, and don't go ahead if you can't tell what it does.`,
      classifierApprovable: false,
      circuitBreaker: 'dangerousRemoval',
      removalRule: 'unparsed_line',
      ...(opts?.alsoOutsideReadsBlocked
        ? { also: ['outsideReadsBlocked'] }
        : {}),
    } as PermissionDecisionReason,
    suggestions: [],
    suppressAlwaysAllowRule: true,
  }
}

/**
 * Official 2.1.326 #306: When sandbox is enabled and auto-allow is OFF,
 * lines setting environment variables (unsafe prefixes, bare assignments,
 * or `+=` appends) ask before running (and unattended runs refuse them).
 */
export function checkSandboxEnvAssignmentWhenAutoAllowOff(
  input: BashToolInput,
  astResult?: ParseForSecurityResult,
): PermissionResult | null {
  if (
    !SandboxManager.isSandboxingEnabled() ||
    SandboxManager.isAutoAllowBashIfSandboxedEnabled() ||
    !shouldUseSandbox(input)
  ) {
    return null
  }
  const bareNames =
    astResult?.kind === 'simple'
      ? astResult.bareAssignmentNames
      : extractBareEnvAssignmentNames(input.command)
  const hasUnsafePrefix =
    astResult?.kind === 'simple'
      ? astResult.commands.some(c => hasUnsafeEnvVarPrefix(c.text, c))
      : splitCommand(input.command).some(sub => hasUnsafeEnvVarPrefix(sub))
  if (!hasUnsafePrefix && !hasUnsafeBareEnvAssignment(bareNames, true)) {
    return null
  }
  const decisionReason: PermissionDecisionReason = {
    type: 'other',
    reason:
      'Setting environment variables in a sandboxed command requires approval when sandbox auto-allow is off',
  }
  return {
    behavior: 'ask',
    decisionReason,
    message: createPermissionRequestMessage(BASH_TOOL_NAME, decisionReason),
    suggestions: [],
  }
}

const SHELL_VAR_SETTING_BUILTINS = new Set([
  'export',
  'declare',
  'typeset',
  'readonly',
  'local',
])

const LEADING_VAR_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/
const ENV_CMD_VAR_ASSIGN_RE =
  /^(?:command\s+)?env(?:\s+-[^\s]+)*\s+[A-Za-z_][A-Za-z0-9_]*=/
const BUILTIN_VAR_ASSIGN_RE =
  /^(?:builtin\s+)?(?:export|declare|typeset|readonly|local)\s+(?:-[A-Za-z+]+\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/

/**
 * Official 2.1.349 (#417): Returns true when the user's shell reads a startup
 * file on every non-interactive `-c` command (such as zsh's `.zshenv` /
 * `/etc/zshenv` / `/etc/zsh/zshenv`, bash's `$BASH_ENV`, or sh/ksh's `$ENV`).
 */
export function shellReadsStartupFilePerCommand(options?: {
  shellPath?: string
  env?: NodeJS.ProcessEnv
  fileExists?: (path: string) => boolean
}): boolean {
  const env = options?.env ?? process.env
  const shellPath = options?.shellPath ?? env.SHELL ?? ''
  const shellBase = shellPath ? basenameCommand(shellPath) : ''
  const exists =
    options?.fileExists ??
    ((p: string) => {
      try {
        return getFsImplementation().existsSync(p)
      } catch {
        return false
      }
    })

  if (shellBase === 'zsh') {
    const zdotdir =
      env.ZDOTDIR?.trim() ||
      (process.platform !== 'win32' ? env.HOME?.trim() : undefined) ||
      homedir()
    if (zdotdir && exists(join(zdotdir, '.zshenv'))) {
      return true
    }
    if (exists('/etc/zshenv') || exists('/etc/zsh/zshenv')) {
      return true
    }
    return false
  }
  if (shellBase === 'bash' || shellBase === 'rbash') {
    return Boolean(env.BASH_ENV?.trim())
  }
  if (
    shellBase === 'sh' ||
    shellBase === 'dash' ||
    shellBase === 'ksh' ||
    shellBase === 'mksh' ||
    shellBase === 'ash'
  ) {
    return Boolean(env.ENV?.trim())
  }
  return Boolean(env.BASH_ENV?.trim() || env.ENV?.trim())
}

/**
 * Official 2.1.349 (#417): Detect whether a Bash command sets any shell or
 * environment variable (leading assignment `VAR=val cmd`, bare assignment
 * `VAR=val`, `+=` append, `env VAR=val cmd`, or `export`/`declare`/`typeset`/
 * `readonly`/`local` assignment).
 */
export function bashCommandSetsVariable(
  command: string,
  astResult?: ParseForSecurityResult,
): boolean {
  if (astResult?.kind === 'simple') {
    if (astResult.bareAssignmentNames.length > 0) {
      return true
    }
    for (const sc of astResult.commands) {
      if (sc.envVars.length > 0) {
        return true
      }
      const cmdName = sc.argv[0] ? basenameCommand(sc.argv[0]) : ''
      if (
        SHELL_VAR_SETTING_BUILTINS.has(cmdName) &&
        sc.argv.slice(1).some(arg => LEADING_VAR_ASSIGN_RE.test(arg))
      ) {
        return true
      }
      if (
        cmdName === 'env' &&
        sc.argv.slice(1).some(arg => /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg))
      ) {
        return true
      }
    }
  }
  for (const part of splitCommand(command)) {
    const trimmed = part.trim()
    if (
      LEADING_VAR_ASSIGN_RE.test(trimmed) ||
      ENV_CMD_VAR_ASSIGN_RE.test(trimmed) ||
      BUILTIN_VAR_ASSIGN_RE.test(trimmed)
    ) {
      return true
    }
  }
  return false
}

/**
 * Official 2.1.349 (#417): In a sandboxed session, ask before a Bash command
 * that sets a variable runs outside the sandbox (or refuse it in `claude -p`
 * / `dontAsk`), if the user's shell reads a startup file like `.zshenv` for
 * every command. Explicit `deny` results are preserved.
 */
export function enforceUnsandboxedVarAssignWithStartupFileAsk(
  input: BashToolInput,
  result: PermissionResult,
  astResult?: ParseForSecurityResult,
  options?: {
    shellPath?: string
    env?: NodeJS.ProcessEnv
    fileExists?: (path: string) => boolean
  },
): PermissionResult {
  if (
    result.behavior === 'deny' ||
    !SandboxManager.isSandboxingEnabled() ||
    shouldUseSandbox(input) ||
    !bashCommandSetsVariable(input.command, astResult) ||
    !shellReadsStartupFilePerCommand(options)
  ) {
    return result
  }
  if (result.behavior === 'allow' || result.behavior === 'passthrough') {
    const decisionReason: PermissionDecisionReason = {
      type: 'other',
      reason:
        'Setting a variable in a command that runs outside the sandbox requires approval because your shell reads a startup file for every command',
    }
    return {
      behavior: 'ask',
      decisionReason,
      message: createPermissionRequestMessage(BASH_TOOL_NAME, decisionReason),
      suggestions: [],
      suppressAlwaysAllowRule: true,
    }
  }
  return result
}

const SHELL_COMPOUND_OR_CONTROL_KEYWORDS = new Set([
  'for',
  'while',
  'until',
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'do',
  'done',
  'case',
  'esac',
  'select',
  'coproc',
  'function',
  '!',
  '{',
  '}',
  '[[',
  '((',
])

const COMPOUND_GROUP_OPS = new Set(['(', ')', '<(', '>(', ';;', ';&', ';;&'])
const COMMAND_SEP_OPS = new Set([';', '&&', '||', '|', '|&', '&', '\n'])
const ENV_ASSIGN_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=.*$/

interface ShellSubstitutionScanResult {
  hasSubstitution: boolean
  substitutionBodies: string[]
  unquotedLines: string[]
}

/**
 * Quote-aware scanner tracking single-quote, double-quote, backslash escape
 * states, balanced `$(...)` nesting (emitting both outer and inner command
 * substitution bodies), backtick substitutions, and top-level unquoted newline
 * command separators.
 */
function scanShellSubstitutionsAndLines(
  command: string,
): ShellSubstitutionScanResult {
  let hasSubstitution = false
  const substitutionBodies: string[] = []
  const unquotedLines: string[] = []

  interface QuoteFrame {
    inSingle: boolean
    inDouble: boolean
    parenDepth: number
    subStart?: number
  }

  const stack: QuoteFrame[] = [
    { inSingle: false, inDouble: false, parenDepth: 0 },
  ]
  let lineStart = 0

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    const top = stack[stack.length - 1]!

    if (top.inSingle) {
      if (ch === "'") {
        top.inSingle = false
      }
      continue
    }

    if (ch === '\\') {
      if (top.inDouble) {
        const next = command[i + 1]
        if (
          next === '"' ||
          next === '\\' ||
          next === '$' ||
          next === '`' ||
          next === '\n'
        ) {
          i++
        }
      } else if (i + 1 < command.length) {
        i++
      }
      continue
    }

    if (!top.inDouble && ch === "'") {
      top.inSingle = true
      continue
    }

    if (ch === '"') {
      top.inDouble = !top.inDouble
      continue
    }

    if (ch === '$' && command[i + 1] === '(') {
      hasSubstitution = true
      stack.push({
        inSingle: false,
        inDouble: false,
        parenDepth: 0,
        subStart: i + 2,
      })
      i++
      continue
    }

    if (ch === '`') {
      hasSubstitution = true
      let body = ''
      let j = i + 1
      while (j < command.length) {
        const bc = command[j]!
        if (bc === '\\' && j + 1 < command.length) {
          const next = command[j + 1]!
          if (next === '$' || next === '`' || next === '\\') {
            body += next
            j += 2
            continue
          }
          if (next === '\n') {
            j += 2
            continue
          }
          if (top.inDouble && next === '"') {
            body += '"'
            j += 2
            continue
          }
        }
        if (bc === '`') {
          break
        }
        body += bc
        j++
      }
      if (body.trim()) {
        substitutionBodies.push(body)
        const nested = scanShellSubstitutionsAndLines(body)
        for (const nb of nested.substitutionBodies) {
          substitutionBodies.push(nb)
        }
      }
      i = j
      continue
    }

    if (stack.length > 1 && !top.inDouble) {
      if (ch === '(') {
        top.parenDepth++
        continue
      }
      if (ch === ')') {
        if (top.parenDepth > 0) {
          top.parenDepth--
        } else {
          const finished = stack.pop()!
          if (finished.subStart !== undefined) {
            const body = command.slice(finished.subStart, i)
            if (body.trim()) {
              substitutionBodies.push(body)
            }
          }
        }
        continue
      }
    }

    if (stack.length === 1 && !top.inDouble && ch === '\n') {
      const seg = command.slice(lineStart, i)
      if (seg.trim()) {
        unquotedLines.push(seg)
      }
      lineStart = i + 1
    }
  }

  while (stack.length > 1) {
    const unclosed = stack.pop()!
    if (unclosed.subStart !== undefined) {
      const body = command.slice(unclosed.subStart)
      if (body.trim()) {
        substitutionBodies.push(body)
      }
    }
  }

  const tail = command.slice(lineStart)
  if (tail.trim()) {
    unquotedLines.push(tail)
  }

  return { hasSubstitution, substitutionBodies, unquotedLines }
}

/**
 * Returns true when `command` uses shell compound statements, control flow,
 * subshells, negation (`!`), or command/process substitution that cannot be
 * reliably decomposed without a tree-sitter AST. Used to fail closed in
 * `checkSandboxAutoAllow` when `astCommands` is unavailable.
 */
export function hasUnparsedCompoundOrControlSyntax(command: string): boolean {
  const scan = scanShellSubstitutionsAndLines(command)
  if (scan.hasSubstitution) {
    return true
  }
  const linesToCheck =
    scan.unquotedLines.length > 0 ? scan.unquotedLines : [command]
  for (const line of linesToCheck) {
    const parsed = tryParseShellCommand(line)
    if (!parsed.success) {
      return true
    }
    let atCommandStart = true
    for (const tok of parsed.tokens) {
      if (typeof tok === 'object' && tok !== null && 'op' in tok) {
        const op = String((tok as { op?: unknown }).op ?? '')
        if (COMPOUND_GROUP_OPS.has(op)) {
          return true
        }
        if (COMMAND_SEP_OPS.has(op)) {
          atCommandStart = true
        }
        continue
      }
      if (typeof tok === 'string') {
        if (atCommandStart) {
          if (SHELL_COMPOUND_OR_CONTROL_KEYWORDS.has(tok)) {
            return true
          }
          if (tok === 'time' || ENV_ASSIGN_TOKEN_RE.test(tok)) {
            continue
          }
          atCommandStart = false
        }
      }
    }
  }
  return false
}

/**
 * Returns true when an `'ask'` decision represents an explicit rule, safety
 * check, outside-reads fence, or non-working-dir security prompt that sandbox
 * auto-allow MUST NEVER override.
 */
export function isNonSandboxOverridableAsk(
  decision: PermissionResult | null | undefined,
): boolean {
  if (!decision || decision.behavior !== 'ask') return false
  const reason = decision.decisionReason
  if (!reason) return false
  return (
    reason.type === 'rule' ||
    reason.type === 'safetyCheck' ||
    reason.type === 'other' ||
    isOutsideReadsBlockedReason(reason)
  )
}

export function hasNonSandboxOverridableAsk(
  subcommandDecisions: readonly PermissionResult[],
  trackedCwdDecision: PermissionResult | null,
  pathResult: PermissionResult,
): boolean {
  return (
    isNonSandboxOverridableAsk(trackedCwdDecision) ||
    isNonSandboxOverridableAsk(pathResult) ||
    subcommandDecisions.some(d => isNonSandboxOverridableAsk(d))
  )
}

/**
 * Official 2.1.354: check whether a sandboxed Bash command references any path
 * listed in `sandbox.filesystem.ask`. When matched, return an explicit `'ask'`
 * decision so sandboxed commands prompt before opening those paths.
 */
export function checkSandboxFilesystemAskPaths(
  input: BashToolInput,
  cwd: string = getCwd(),
  askPathsOverride?: readonly string[],
): PermissionResult | null {
  const askPaths = askPathsOverride ?? getSandboxFilesystemAskPaths()
  if (askPaths.length === 0) return null
  if (
    askPathsOverride === undefined &&
    (!SandboxManager.isSandboxingEnabled() || !shouldUseSandbox(input))
  ) {
    return null
  }
  const command = input.command
  const parsed = tryParseShellCommand(command)
  // Split into subcommand token groups so we can track `cd <dir>` before
  // resolving relative paths in subsequent subcommands (e.g. `cd /secret && cat key.pem`).
  const subcommands: string[][] = [[]]
  if (parsed.success) {
    for (const tok of parsed.tokens) {
      if (typeof tok === 'string') {
        if (tok.length > 0) {
          subcommands[subcommands.length - 1]!.push(tok)
        }
      } else if (tok && typeof tok === 'object' && 'op' in tok) {
        const op = (tok as { op?: unknown }).op
        if (
          op === '&&' ||
          op === '||' ||
          op === ';' ||
          op === '|' ||
          op === '\n' ||
          op === '&'
        ) {
          if (subcommands[subcommands.length - 1]!.length > 0) {
            subcommands.push([])
          }
        }
      }
    }
  } else {
    for (const part of command.split(/(?:&&|\|\||[;\n|])/)) {
      const toks = part.trim().split(/\s+/).filter(Boolean)
      if (toks.length > 0) {
        subcommands.push(toks)
      }
    }
  }

  let effectiveCwd = cwd
  let prevCwd = cwd

  for (const tokens of subcommands) {
    if (tokens.length === 0) continue

    // Check every token against sandbox.filesystem.ask using the current effectiveCwd
    for (const raw of tokens) {
      // Strip leading redirection prefixes (e.g. `</secret/file`, `>>/secret/file`)
      // and `--flag=value` prefixes
      const cleaned = raw
        .replace(/^[\d&]*[<>]{1,2}/, '')
        .replace(/^--?[A-Za-z0-9_-]+=/, '')
        .replace(/^['"]|['"]$/g, '')
      if (!cleaned || cleaned.startsWith('-')) continue
      // Candidate path if absolute, tilde, relative with slash, or direct filename
      const candidate =
        cleaned.startsWith('/') || cleaned.startsWith('~')
          ? cleaned
          : resolvePath(effectiveCwd, cleaned)
      const matched = matchSandboxFilesystemAskPath(candidate, askPaths)
      if (matched !== null) {
        const reason = `Sandboxed command accesses "${matched}" listed in sandbox.filesystem.ask and requires approval`
        return {
          behavior: 'ask',
          message: createPermissionRequestMessage(BASH_TOOL_NAME, {
            type: 'other',
            reason,
          }),
          decisionReason: {
            type: 'other',
            reason,
          },
          suppressAlwaysAllowRule: true,
        }
      }
    }

    // Track `cd` / `pushd` directory transitions for subsequent subcommands
    let cmdIdx = 0
    while (
      cmdIdx < tokens.length &&
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cmdIdx]!)
    ) {
      cmdIdx++
    }
    const cmdName = tokens[cmdIdx]
    if (cmdName === 'cd' || cmdName === 'pushd') {
      let argIdx = cmdIdx + 1
      while (argIdx < tokens.length) {
        const a = tokens[argIdx]!
        if (a === '--') {
          argIdx++
          break
        }
        if (a === '-L' || a === '-P' || a === '-e' || a === '-@') {
          argIdx++
          continue
        }
        break
      }
      const rawTarget = tokens[argIdx]?.replace(/^['"]|['"]$/g, '')
      let nextDir: string | undefined
      if (!rawTarget) {
        nextDir = homedir()
      } else if (rawTarget === '-') {
        nextDir = prevCwd
      } else if (rawTarget.startsWith('~')) {
        nextDir = expandTilde(rawTarget)
      } else if (rawTarget.startsWith('/')) {
        nextDir = rawTarget
      } else if (!rawTarget.includes('$')) {
        nextDir = resolvePath(effectiveCwd, rawTarget)
      }
      if (nextDir) {
        prevCwd = effectiveCwd
        effectiveCwd = nextDir
      }
    }
  }
  return null
}

/**
 * Checks if a command should be auto-allowed when sandboxed.
 * Returns early if there are explicit deny/ask rules that should be respected.
 *
 * Evaluates against AST-extracted `astCommands` when available, and fails
 * closed on compound/control-flow/subshell/negation commands when AST is
 * unavailable so `for`/`if`/`!`/subshells can never bypass deny or ask rules.
 */
export function checkSandboxAutoAllow(
  input: BashToolInput,
  toolPermissionContext: ToolPermissionContext,
  astCommands?: readonly SimpleCommand[],
): PermissionResult {
  const command = input.command.trim()

  // Check for explicit exact + prefix deny/ask rules on the full command
  const fullExact = bashToolCheckExactMatchPermission(
    input,
    toolPermissionContext,
  )
  if (fullExact.behavior === 'deny') {
    return fullExact
  }
  const { matchingDenyRules, matchingAskRules } = matchingRulesForInput(
    input,
    toolPermissionContext,
    'prefix',
  )

  // Return immediately if there's an explicit deny rule on the full command
  if (matchingDenyRules[0] !== undefined) {
    return {
      behavior: 'deny',
      message: `Permission to use ${BASH_TOOL_NAME} with command ${command} has been denied.`,
      decisionReason: {
        type: 'rule',
        rule: matchingDenyRules[0],
      },
    }
  }

  // SECURITY: Check EVERY subcommand (including single-command AST spans such
  // as `! curl ...` or `for i in 1; do curl ...; done` where `astCommands` has
  // length 1 but differs from the full command!) against deny/ask rules BEFORE
  // any ask returns so deny across all subcommands always beats ask.
  const subcommandItems: Array<{ text: string; astCommand?: SimpleCommand }> =
    astCommands !== undefined
      ? astCommands.map(cmd => ({ text: cmd.text, astCommand: cmd }))
      : [
          ...splitCommand(command),
          ...scanShellSubstitutionsAndLines(command).substitutionBodies.flatMap(
            body => splitCommand(body),
          ),
        ].flatMap(sub => {
          const stripped = stripShellControlPrefixesForDeny(sub)
          return stripped && stripped !== sub
            ? [{ text: sub }, { text: stripped }]
            : [{ text: sub }]
        })

  let firstAskRule: PermissionRule | undefined
  for (const item of subcommandItems) {
    const subInput = { command: item.text }
    const subExact = bashToolCheckExactMatchPermission(
      subInput,
      toolPermissionContext,
      item.astCommand,
    )
    if (subExact.behavior === 'deny') {
      return {
        behavior: 'deny',
        message: `Permission to use ${BASH_TOOL_NAME} with command ${command} has been denied.`,
        decisionReason: subExact.decisionReason,
      }
    }
    const subResult = matchingRulesForInput(
      subInput,
      toolPermissionContext,
      'prefix',
      { astCommand: item.astCommand },
    )
    // Deny takes priority — return immediately
    if (subResult.matchingDenyRules[0] !== undefined) {
      return {
        behavior: 'deny',
        message: `Permission to use ${BASH_TOOL_NAME} with command ${command} has been denied.`,
        decisionReason: {
          type: 'rule',
          rule: subResult.matchingDenyRules[0],
        },
      }
    }
    // Stash first ask match; don't return yet (deny across all subs takes priority)
    if (!firstAskRule) {
      if (
        subExact.behavior === 'ask' &&
        subExact.decisionReason?.type === 'rule'
      ) {
        firstAskRule = subExact.decisionReason.rule
      } else {
        firstAskRule = subResult.matchingAskRules[0]
      }
    }
  }
  if (firstAskRule) {
    return {
      behavior: 'ask',
      message: createPermissionRequestMessage(BASH_TOOL_NAME),
      decisionReason: {
        type: 'rule',
        rule: firstAskRule,
      },
    }
  }

  // Full-command ask check (after all deny sources have been exhausted)
  if (fullExact.behavior === 'ask') {
    return fullExact
  }
  if (matchingAskRules[0] !== undefined) {
    return {
      behavior: 'ask',
      message: createPermissionRequestMessage(BASH_TOOL_NAME),
      decisionReason: {
        type: 'rule',
        rule: matchingAskRules[0],
      },
    }
  }

  // Fail closed when AST is unavailable and command contains compound
  // statements, control flow, subshells, negation, or substitutions.
  if (
    astCommands === undefined &&
    hasUnparsedCompoundOrControlSyntax(command)
  ) {
    return {
      behavior: 'passthrough',
      message:
        'Compound or control-flow command cannot be sandbox auto-allowed without AST analysis',
    }
  }

  // Official 2.1.326 #306/#231 (`Lpt` @295803007): never sandbox-auto-allow
  // commands with unsafe env-var prefixes, `+=` appends, non-allowlisted bare
  // env assignments, or `/dev/tcp`/`/dev/udp` redirects.
  const sandboxBareAssignNames = extractBareEnvAssignmentNames(command)
  if (
    hasUnsafeBareEnvAssignment(sandboxBareAssignNames, true) ||
    subcommandItems.some(item =>
      hasUnsafeEnvVarPrefix(item.text, item.astCommand),
    ) ||
    /\/dev\/(?:tcp|udp)\//.test(command)
  ) {
    return {
      behavior: 'passthrough',
      message:
        'Command sets environment variables or opens a network device and cannot be sandbox auto-allowed',
    }
  }

  // Official 2.1.354: never sandbox-auto-allow commands accessing
  // `sandbox.filesystem.ask` paths — prompt the user first.
  const fsAskResult = checkSandboxFilesystemAskPaths(input)
  if (fsAskResult !== null) {
    return fsAskResult
  }

  // No explicit rules, so auto-allow with sandbox
  return {
    behavior: 'allow',
    updatedInput: input,
    decisionReason: {
      type: 'other',
      reason: 'Auto-allowed with sandbox (autoAllowBashIfSandboxed enabled)',
    },
  }
}

/**
 * Evaluate sandbox auto-allow for a plain unquoted heredoc AST (`#73`),
 * ensuring prompt deny/ask rules, path constraints (`Read`/`Edit` deny &
 * `safetyCheck`), `cd+git`, and AST-extracted subcommand deny/ask rules all
 * execute before returning `allow`.
 */
export async function checkPlainHeredocSandboxAutoAllow(
  input: BashToolInput,
  context: ToolUseContext,
  astCommands: readonly SimpleCommand[],
  skipPromptClassifier: boolean,
): Promise<PermissionResult> {
  const toolPermissionContext = context.getAppState().toolPermissionContext
  const astRedirects = astCommands.flatMap(c => c.redirects)
  const subTexts = astCommands.map(c => c.text)
  const cdCount = subTexts.filter(cmd => isNormalizedCdCommand(cmd)).length
  const compoundCommandHasCd = cdCount > 0
  const hasGit = subTexts.some(cmd => isNormalizedGitCommand(cmd.trim()))

  const pathResult = checkPathConstraints(
    input,
    getCwd(),
    toolPermissionContext,
    compoundCommandHasCd,
    astRedirects,
    [...astCommands],
  )
  if (pathResult.behavior === 'deny') {
    return pathResult
  }

  const sandboxResult = checkSandboxAutoAllow(
    input,
    toolPermissionContext,
    astCommands,
  )
  if (sandboxResult.behavior === 'deny') {
    return sandboxResult
  }

  if (isClassifierPermissionsEnabled() && !skipPromptClassifier) {
    const denyDescriptions = getBashPromptDenyDescriptions(
      toolPermissionContext,
    )
    const askDescriptions = getBashPromptAskDescriptions(toolPermissionContext)
    if (denyDescriptions.length > 0 || askDescriptions.length > 0) {
      const [denyResult, askResult] = await Promise.all([
        denyDescriptions.length > 0
          ? classifyBashCommand(
              input.command,
              getCwd(),
              denyDescriptions,
              'deny',
              context.abortController.signal,
              context.options.isNonInteractiveSession,
            )
          : null,
        askDescriptions.length > 0
          ? classifyBashCommand(
              input.command,
              getCwd(),
              askDescriptions,
              'ask',
              context.abortController.signal,
              context.options.isNonInteractiveSession,
            )
          : null,
      ])
      if (context.abortController.signal.aborted) {
        throw new AbortError()
      }
      if (denyResult?.matches && denyResult.confidence === 'high') {
        return {
          behavior: 'deny',
          message: `Denied by Bash prompt rule: "${denyResult.matchedDescription}"`,
          decisionReason: {
            type: 'other',
            reason: `Denied by Bash prompt rule: "${denyResult.matchedDescription}"`,
          },
        }
      }
      if (askResult?.matches && askResult.confidence === 'high') {
        return {
          behavior: 'ask',
          message: createPermissionRequestMessage(BASH_TOOL_NAME),
          decisionReason: {
            type: 'other',
            reason: `Required by Bash prompt rule: "${askResult.matchedDescription}"`,
            bashMissKind: 'prompt-ask-rule',
          },
          suggestions: suggestionForExactCommand(input.command),
        }
      }
    }
  }

  if (sandboxResult.behavior !== 'allow') {
    return sandboxResult
  }
  if (isNonSandboxOverridableAsk(pathResult)) {
    return pathResult
  }
  if (
    cdCount > 1 ||
    (hasGit &&
      (compoundCommandHasCd || commandWritesToGitInternalPaths(input.command)))
  ) {
    return {
      behavior: 'passthrough',
      message: 'Heredoc compound cd/git requires explicit approval',
    }
  }
  return sandboxResult
}

/**
 * Filter out `cd ${cwd}` prefix subcommands, keeping astCommands aligned.
 * Extracted to keep bashToolHasPermission under Bun's feature() DCE
 * complexity threshold — inlining this breaks pendingClassifierCheck
 * attachment in ~10 classifier tests.
 */
export function filterCdCwdSubcommands(
  rawSubcommands: string[],
  astCommands: SimpleCommand[] | undefined,
  cwd: string,
  cwdMingw: string,
): { subcommands: string[]; astCommandsByIdx: (SimpleCommand | undefined)[] } {
  const subcommands: string[] = []
  const astCommandsByIdx: (SimpleCommand | undefined)[] = []
  for (let i = 0; i < rawSubcommands.length; i++) {
    const cmd = rawSubcommands[i]!
    if (cmd === `cd ${cwd}` || cmd === `cd ${cwdMingw}`) continue
    subcommands.push(cmd)
    astCommandsByIdx.push(astCommands?.[i])
  }
  return { subcommands, astCommandsByIdx }
}

function collectSubcommandCandidatesForDeny(
  command: string,
  astRoot?: Node | null,
): string[] {
  const candidates = new Set<string>()
  const addSub = (raw: string): void => {
    const trimmed = raw.trim()
    if (!trimmed) return
    candidates.add(trimmed)
    const stripped = stripShellControlPrefixesForDeny(trimmed)
    if (stripped) candidates.add(stripped)
  }

  if (astRoot) {
    const stack: Node[] = [astRoot]
    while (stack.length > 0) {
      const node = stack.pop()!
      if (node.type === 'command') {
        addSub(node.text)
      }
      for (const ch of node.children) {
        if (ch) stack.push(ch)
      }
    }
  }

  for (const sub of splitCommand(command)) {
    addSub(sub)
  }

  // Quote-aware scan of command substitutions `$(...)` (including nested) and
  // `` `...` `` so deny rules on both outer and inner commands still fire when
  // tree-sitter AST is unavailable.
  for (const body of scanShellSubstitutionsAndLines(command)
    .substitutionBodies) {
    for (const sub of splitCommand(body)) {
      addSub(sub)
    }
  }

  return Array.from(candidates)
}

function checkSubcommandsDenyOnly(
  input: BashToolInput,
  toolPermissionContext: ToolPermissionContext,
  astRoot?: Node | null,
): PermissionResult | null {
  for (const sub of collectSubcommandCandidatesForDeny(
    input.command,
    astRoot,
  )) {
    const subInput = { ...input, command: sub }
    const subExact = bashToolCheckExactMatchPermission(
      subInput,
      toolPermissionContext,
    )
    if (subExact.behavior === 'deny') {
      return {
        behavior: 'deny',
        message: `Permission to use ${BASH_TOOL_NAME} with command ${input.command} has been denied.`,
        decisionReason: subExact.decisionReason,
      }
    }
    const subDeny = matchingRulesForInput(
      subInput,
      toolPermissionContext,
      'prefix',
    ).matchingDenyRules[0]
    if (subDeny !== undefined) {
      return {
        behavior: 'deny',
        message: `Permission to use ${BASH_TOOL_NAME} with command ${input.command} has been denied.`,
        decisionReason: { type: 'rule', rule: subDeny },
      }
    }
  }
  return null
}

const MAX_REDIRECT_DENY_PASSES = 16

function hasPolicyBashDenyRule(
  toolPermissionContext: ToolPermissionContext,
): boolean {
  const policyRules = toolPermissionContext.alwaysDenyRules.policySettings ?? []
  return policyRules.some(
    rule => permissionRuleValueFromString(rule).toolName === BASH_TOOL_NAME,
  )
}

function isRedirectDenyRecheckSkipped(
  toolPermissionContext: ToolPermissionContext,
): boolean {
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_REDIRECT_DENY_RECHECK) &&
    !hasPolicyBashDenyRule(toolPermissionContext)
  )
}

function rewriteDenyMessageForOriginalCommand(
  denyResult: PermissionResult,
  originalCommand: string,
): PermissionResult {
  if (denyResult.behavior !== 'deny') return denyResult
  const prefix = `Permission to use ${BASH_TOOL_NAME} with command `
  if (!denyResult.message.startsWith(prefix)) return denyResult
  return {
    ...denyResult,
    message: `${prefix}${originalCommand} has been denied.`,
  }
}

function blankByteSpansPreservingNewlines(
  source: string,
  spans: readonly [number, number][],
): string {
  if (spans.length === 0) return source
  const buf = Buffer.from(source)
  let changed = false
  for (const [rawStart, rawEnd] of spans) {
    const start = Math.max(0, Math.min(rawStart, buf.length))
    const end = Math.max(start, Math.min(rawEnd, buf.length))
    for (let i = start; i < end; i++) {
      if (buf[i] !== 0x0a && buf[i] !== 0x20) {
        buf[i] = 0x20
        changed = true
      }
    }
  }
  return changed ? buf.toString() : source
}

/**
 * Official 2.1.337 `gxn` / `ujr`: blank AST redirection spans (`file_redirect`,
 * `herestring_redirect`, `heredoc_redirect` + heredoc bodies) for a single pass.
 */
function blankAstRedirectionSpansOnce(command: string, astRoot: Node): string {
  const spans: Array<[number, number]> = []
  const stack: Node[] = [astRoot]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === 'file_redirect' || node.type === 'herestring_redirect') {
      const opIdx = node.children.findIndex(
        c => c.type !== 'file_descriptor' && c.type !== 'variable_name',
      )
      if (opIdx >= 0) {
        const opNode = node.children[opIdx]
        const endChildIdx = opNode?.type.endsWith('&-') ? opIdx + 1 : opIdx + 2
        const endIndex =
          node.children[endChildIdx - 1]?.endIndex ?? node.endIndex
        spans.push([node.startIndex, endIndex])
      } else {
        spans.push([node.startIndex, node.endIndex])
      }
      continue
    }
    if (node.type === 'heredoc_redirect') {
      const opIdx = node.children.findIndex(
        c => c.type === '<<' || c.type === '<<-',
      )
      if (opIdx >= 0) {
        const startEnd =
          node.children[opIdx + 1]?.endIndex ??
          node.children[opIdx]?.endIndex ??
          node.endIndex
        spans.push([node.startIndex, startEnd])
        for (const ch of node.children) {
          if (ch.type === 'heredoc_body' || ch.type === 'heredoc_end') {
            spans.push([ch.startIndex, ch.endIndex])
          }
        }
      } else {
        spans.push([node.startIndex, node.endIndex])
      }
      continue
    }
    for (const ch of node.children) {
      if (ch) stack.push(ch)
    }
  }
  return blankByteSpansPreservingNewlines(command, spans)
}

function isRedirectPrefixBoundary(command: string, idx: number): boolean {
  if (idx <= 0) return true
  const prev = command[idx - 1]!
  return /[\s;&|(){}]/.test(prev)
}

function findOptionalFdPrefixStart(command: string, opStart: number): number {
  let k = opStart - 1
  while (k >= 0 && command[k]! >= '0' && command[k]! <= '9') {
    k--
  }
  if (k + 1 < opStart && isRedirectPrefixBoundary(command, k + 1)) {
    return k + 1
  }
  if (opStart > 2 && command[opStart - 1] === '}') {
    let braceIdx = opStart - 2
    while (braceIdx >= 0 && /[A-Za-z0-9_]/.test(command[braceIdx]!)) {
      braceIdx--
    }
    if (
      braceIdx >= 0 &&
      command[braceIdx] === '{' &&
      /^\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(command.slice(braceIdx, opStart)) &&
      isRedirectPrefixBoundary(command, braceIdx)
    ) {
      return braceIdx
    }
  }
  return opStart
}

function consumeShellRedirectWord(
  command: string,
  start: number,
): { end: number; unquoted: string } {
  let pos = start
  let unquoted = ''
  while (pos < command.length) {
    const ch = command[pos]!
    if (ch === "'") {
      pos++
      while (pos < command.length && command[pos] !== "'") {
        unquoted += command[pos]!
        pos++
      }
      if (pos < command.length) pos++
      continue
    }
    if (ch === '"') {
      pos++
      while (pos < command.length && command[pos] !== '"') {
        if (command[pos] === '\\' && pos + 1 < command.length) {
          const next = command[pos + 1]!
          if (
            next === '"' ||
            next === '\\' ||
            next === '$' ||
            next === '`' ||
            next === '\n'
          ) {
            unquoted += next
            pos += 2
            continue
          }
        }
        unquoted += command[pos]!
        pos++
      }
      if (pos < command.length) pos++
      continue
    }
    if (ch === '\\') {
      if (pos + 1 < command.length) {
        unquoted += command[pos + 1]!
        pos += 2
      } else {
        pos++
      }
      continue
    }
    if (/[\s;&|()<>]/.test(ch)) {
      break
    }
    unquoted += ch
    pos++
  }
  return { end: pos, unquoted }
}

/**
 * Quote-aware shell redirection blanker used when tree-sitter AST is
 * unavailable. Blanks unquoted input/output/herestring/heredoc redirection
 * spans (including heredoc bodies so heredoc data never becomes a fake command)
 * while leaving single-quoted, double-quoted, backslash-escaped, and process
 * substitution (`<(` / `>(`) syntax intact.
 * @internal exported for unit tests
 */
export function blankShellRedirectionSpansOnce(command: string): string {
  const chars = command.split('')
  let changed = false
  let inSingle = false
  let inDouble = false
  const pendingHeredocs: Array<{ delim: string; stripTabs: boolean }> = []

  const blankRange = (start: number, end: number): void => {
    for (let p = start; p < end; p++) {
      if (chars[p] !== '\n' && chars[p] !== ' ') {
        chars[p] = ' '
        changed = true
      }
    }
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!

    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }

    if (inDouble) {
      if (ch === '\\' && i + 1 < command.length) {
        i++
        continue
      }
      if (ch === '"') inDouble = false
      continue
    }

    if (ch === '\\') {
      if (i + 1 < command.length) i++
      continue
    }

    if (ch === "'") {
      inSingle = true
      continue
    }

    if (ch === '"') {
      inDouble = true
      continue
    }

    if (ch === '#' && isRedirectPrefixBoundary(command, i)) {
      while (i + 1 < command.length && command[i + 1] !== '\n') {
        i++
      }
      continue
    }

    if (ch === '\n') {
      if (pendingHeredocs.length > 0) {
        let pos = i + 1
        for (const hd of pendingHeredocs) {
          while (pos < command.length) {
            const nlIdx = command.indexOf('\n', pos)
            const lineEnd = nlIdx === -1 ? command.length : nlIdx
            const rawLine = command.slice(pos, lineEnd)
            const normalizedLine = hd.stripTabs
              ? rawLine.replace(/^\t+/, '')
              : rawLine
            blankRange(pos, lineEnd)
            pos = nlIdx === -1 ? command.length : nlIdx + 1
            if (normalizedLine === hd.delim) {
              break
            }
          }
        }
        pendingHeredocs.length = 0
        i = pos - 1
      }
      continue
    }

    if ((ch === '<' || ch === '>') && command[i + 1] === '(') {
      i++
      continue
    }

    let redirStart = i
    let opLen = 0
    let kind: 'file' | 'dup' | 'herestring' | 'heredoc' | null = null
    let stripTabs = false

    if (
      ch === '&' &&
      command[i + 1] === '>' &&
      (i === 0 ||
        (command[i - 1] !== '&' &&
          command[i - 1] !== '>' &&
          command[i - 1] !== '<'))
    ) {
      opLen = command[i + 2] === '>' ? 3 : 2
      kind = 'file'
    } else if (ch === '<' || ch === '>') {
      redirStart = findOptionalFdPrefixStart(command, i)
      if (command.startsWith('<<<', i)) {
        opLen = 3
        kind = 'herestring'
      } else if (command.startsWith('<<-', i)) {
        opLen = 3
        kind = 'heredoc'
        stripTabs = true
      } else if (command.startsWith('<<', i)) {
        opLen = 2
        kind = 'heredoc'
      } else if (
        command.startsWith('>>', i) ||
        command.startsWith('>|', i) ||
        command.startsWith('<>', i)
      ) {
        opLen = 2
        kind = 'file'
      } else if (command.startsWith('>&', i) || command.startsWith('<&', i)) {
        opLen = 2
        kind = 'dup'
      } else {
        opLen = 1
        kind = 'file'
      }
    }

    if (kind === null) continue

    let pos = i + opLen
    if (kind === 'dup' && command[pos] === '-') {
      pos++
      blankRange(redirStart, pos)
      i = pos - 1
      continue
    }

    while (
      pos < command.length &&
      (command[pos] === ' ' || command[pos] === '\t')
    ) {
      pos++
    }
    const { end, unquoted } = consumeShellRedirectWord(command, pos)
    if (end > pos) {
      blankRange(redirStart, end)
      if (kind === 'heredoc' && unquoted.length > 0) {
        pendingHeredocs.push({ delim: unquoted, stripTabs })
      }
      i = end - 1
    } else {
      blankRange(redirStart, i + opLen)
      i = i + opLen - 1
    }
  }

  return changed ? chars.join('') : command
}

function evaluateBashDenyOnlyForStrippedCommand(
  strippedCommand: string,
  originalInput: BashToolInput,
  toolPermissionContext: ToolPermissionContext,
  astRoot?: Node | null,
): PermissionResult | null {
  const strippedInput: BashToolInput = {
    ...originalInput,
    command: strippedCommand,
  }
  const exactRes = bashToolCheckExactMatchPermission(
    strippedInput,
    toolPermissionContext,
  )
  if (exactRes.behavior === 'deny') {
    return rewriteDenyMessageForOriginalCommand(exactRes, originalInput.command)
  }
  const fullDeny = matchingRulesForInput(
    strippedInput,
    toolPermissionContext,
    'prefix',
  ).matchingDenyRules[0]
  if (fullDeny !== undefined) {
    return {
      behavior: 'deny',
      message: `Permission to use ${BASH_TOOL_NAME} with command ${originalInput.command} has been denied.`,
      decisionReason: { type: 'rule', rule: fullDeny },
    }
  }
  const subDeny = checkSubcommandsDenyOnly(
    strippedInput,
    toolPermissionContext,
    astRoot,
  )
  if (subDeny !== null) {
    return rewriteDenyMessageForOriginalCommand(subDeny, originalInput.command)
  }
  return null
}

function checkRedirectStrippedDenyRulesSync(
  input: BashToolInput,
  toolPermissionContext: ToolPermissionContext,
): PermissionResult | null {
  if (
    !/[<>]/.test(input.command) ||
    getRuleByContentsForToolName(toolPermissionContext, BASH_TOOL_NAME, 'deny')
      .size === 0 ||
    isRedirectDenyRecheckSkipped(toolPermissionContext)
  ) {
    return null
  }
  let current = input.command
  for (let pass = 0; pass < MAX_REDIRECT_DENY_PASSES; pass++) {
    const next = blankShellRedirectionSpansOnce(current)
    if (next === current) break
    current = next
    const denied = evaluateBashDenyOnlyForStrippedCommand(
      current,
      input,
      toolPermissionContext,
    )
    if (denied !== null) {
      return denied
    }
  }
  return null
}

/**
 * Official 2.1.337 `ujr` — whenever a Bash permission check did not return
 * `deny`, the command contains `<` or `>`, and Bash deny rules exist,
 * iteratively blank redirection spans (up to 16 passes, using tree-sitter AST
 * when available and quote-aware shell scanning otherwise) and re-evaluate
 * Bash deny rules so leading/embedded redirections can never bypass deny rules.
 */
export async function recheckRedirectDenyRules(
  result: PermissionResult,
  input: BashToolInput,
  context: ToolUseContext,
): Promise<PermissionResult> {
  const toolPermissionContext = context.getAppState().toolPermissionContext
  if (
    result.behavior === 'deny' ||
    !/[<>]/.test(input.command) ||
    getRuleByContentsForToolName(toolPermissionContext, BASH_TOOL_NAME, 'deny')
      .size === 0 ||
    isRedirectDenyRecheckSkipped(toolPermissionContext)
  ) {
    return result
  }

  let current = input.command
  for (let pass = 0; pass < MAX_REDIRECT_DENY_PASSES; pass++) {
    const astRoot = await parseCommandRaw(current)
    let next: string
    if (astRoot !== null && astRoot !== PARSE_ABORTED) {
      next = blankAstRedirectionSpansOnce(current, astRoot)
    } else {
      next = blankShellRedirectionSpansOnce(current)
    }
    if (next === current) break
    current = next

    let nextAstRoot: Node | null = null
    if (astRoot !== null && astRoot !== PARSE_ABORTED) {
      const reparsed = await parseCommandRaw(current)
      if (reparsed !== null && reparsed !== PARSE_ABORTED) {
        nextAstRoot = reparsed
      }
    }

    const denied = evaluateBashDenyOnlyForStrippedCommand(
      current,
      input,
      toolPermissionContext,
      nextAstRoot,
    )
    if (denied !== null) {
      const isDangerousRemoval =
        result.decisionReason?.type === 'safetyCheck' &&
        result.decisionReason.circuitBreaker === 'dangerousRemoval'
      if (isDangerousRemoval) {
        return {
          ...denied,
          decisionReason: {
            type: 'subcommandResults',
            reasons: new Map([
              [input.command, denied],
              [`${input.command} (removal)`, result],
            ]),
          },
        }
      }
      return denied
    }
  }

  return result
}

/**
 * Enforce full-command, subcommand, and path-constraint `deny` rules BEFORE
 * any early `ask` gate (`emptyVarRm`, `shellDashC`, `eutPeel`, `awk`,
 * legacy misparsing, or fanout cap) so `deny` always wins over `ask`.
 */
export function checkPreGateDenyRules(
  input: BashToolInput,
  toolPermissionContext: ToolPermissionContext,
): PermissionResult | null {
  const exactMatchResult = bashToolCheckExactMatchPermission(
    input,
    toolPermissionContext,
  )
  if (exactMatchResult.behavior === 'deny') {
    return exactMatchResult
  }
  const fullDeny = matchingRulesForInput(input, toolPermissionContext, 'prefix')
    .matchingDenyRules[0]
  if (fullDeny !== undefined) {
    return {
      behavior: 'deny',
      message: `Permission to use ${BASH_TOOL_NAME} with command ${input.command} has been denied.`,
      decisionReason: { type: 'rule', rule: fullDeny },
    }
  }
  const subDeny = checkSubcommandsDenyOnly(input, toolPermissionContext)
  if (subDeny !== null) {
    return subDeny
  }
  const redirectDeny = checkRedirectStrippedDenyRulesSync(
    input,
    toolPermissionContext,
  )
  if (redirectDeny !== null) {
    return redirectDeny
  }
  const pathResult = checkPathConstraints(
    input,
    getCwd(),
    toolPermissionContext,
    commandHasAnyCd(input.command),
  )
  if (pathResult.behavior === 'deny') {
    return pathResult
  }
  return null
}

/**
 * Early-exit deny enforcement for the AST too-complex and checkSemantics
 * paths. Checks exact-match deny, full-command prefix/wildcard deny,
 * subcommand deny (from AST `command` nodes and split/control-flow-stripped
 * subcommands), and redirect deny BEFORE honoring any exact-match ask/allow.
 */
export function checkEarlyExitDeny(
  input: BashToolInput,
  toolPermissionContext: ToolPermissionContext,
  astRoot?: Node | null,
): PermissionResult | null {
  const exactMatchResult = bashToolCheckExactMatchPermission(
    input,
    toolPermissionContext,
  )
  if (exactMatchResult.behavior === 'deny') {
    return exactMatchResult
  }
  const denyMatch = matchingRulesForInput(
    input,
    toolPermissionContext,
    'prefix',
  ).matchingDenyRules[0]
  if (denyMatch !== undefined) {
    return {
      behavior: 'deny',
      message: `Permission to use ${BASH_TOOL_NAME} with command ${input.command} has been denied.`,
      decisionReason: { type: 'rule', rule: denyMatch },
    }
  }
  const subDeny = checkSubcommandsDenyOnly(
    input,
    toolPermissionContext,
    astRoot,
  )
  if (subDeny !== null) {
    return subDeny
  }
  const redirectDeny = checkTooComplexRedirectDeny(
    astRoot ?? null,
    input.command,
    toolPermissionContext,
  )
  if (redirectDeny !== null) {
    return redirectDeny
  }
  if (exactMatchResult.behavior !== 'passthrough') {
    return exactMatchResult
  }
  return null
}

/**
 * checkSemantics-path deny enforcement. Calls checkEarlyExitDeny (exact-match
 * + full-command prefix deny), then checks each individual SimpleCommand .text
 * span against prefix deny rules. The per-subcommand check is needed because
 * filterRulesByContentsMatchingInput has a compound-command guard
 * (splitCommand().length > 1 → prefix rules return false) that defeats
 * `Bash(eval:*)` matching against a full pipeline like `echo foo | eval rm`.
 * Each SimpleCommand span is a single command, so the guard doesn't fire.
 *
 * Separate helper (not folded into checkEarlyExitDeny or inlined at the call
 * site) because bashToolHasPermission is tight against Bun's feature() DCE
 * complexity threshold — adding even ~5 lines there breaks
 * feature('BASH_CLASSIFIER') evaluation and drops pendingClassifierCheck.
 */
export function checkSemanticsDeny(
  input: BashToolInput,
  toolPermissionContext: ToolPermissionContext,
  commands: readonly { text: string }[],
): PermissionResult | null {
  const fullCmd = checkEarlyExitDeny(input, toolPermissionContext)
  if (fullCmd !== null) return fullCmd
  for (const cmd of commands) {
    const subDeny = matchingRulesForInput(
      { ...input, command: cmd.text },
      toolPermissionContext,
      'prefix',
    ).matchingDenyRules[0]
    if (subDeny !== undefined) {
      return {
        behavior: 'deny',
        message: `Permission to use ${BASH_TOOL_NAME} with command ${input.command} has been denied.`,
        decisionReason: { type: 'rule', rule: subDeny },
      }
    }
  }
  return null
}

/**
 * densable e_d — true when the AST contains a bare `&` background operator
 * (not the `&&` binary_expression form). Defers execution past approval-time
 * safety checks, so auto-allow must not stick.
 */
function astHasDeferredBackgroundOperator(node: {
  type: string
  children: readonly { type: string; children: readonly unknown[] }[]
}): boolean {
  for (const child of node.children) {
    if (!child) continue
    if (child.type === 'ERROR') return true
    if (child.type === '&') {
      if (node.type !== 'binary_expression') return true
      continue
    }
    if (
      Array.isArray(child.children) &&
      astHasDeferredBackgroundOperator(
        child as {
          type: string
          children: readonly { type: string; children: readonly unknown[] }[]
        },
      )
    ) {
      return true
    }
  }
  return false
}

/**
 * Heuristic bare-`&` detector used when AST parse is unavailable
 * (`TREE_SITTER_BASH` product-off). Gold Lon always has AST `s6t`.
 * Strip POSIX quotes first so URL query `&` is not a background operator,
 * then strip digraphs (`&&`, `||`, `&>`, `<&`, `>&`, `&>>`).
 */
export function hasBareBackgroundOperatorHeuristic(command: string): boolean {
  const stripped = command
    .replace(/'[^']*'/g, ' ')
    .replace(/"(?:\\.|[^"\\])*"/g, ' ')
    .replace(/&&/g, ' ')
    .replace(/\|\|/g, ' ')
    .replace(/&>>/g, ' ')
    .replace(/&>/g, ' ')
    .replace(/<&/g, ' ')
    .replace(/>&/g, ' ')
  return /&/.test(stripped)
}

/**
 * densable Lon: when the inner permission check would allow, re-check for a
 * bare `&` background operator and force a non-classifier-approvable
 * safetyCheck (auto mode still classifies via circuitBreaker; dialog otherwise).
 */
export async function applyBackgroundOperatorCircuitBreaker(
  input: BashToolInput,
  result: PermissionResult,
): Promise<PermissionResult> {
  if (result.behavior !== 'allow' || !input.command.includes('&')) {
    return result
  }
  // Parse AST independently of TREE_SITTER shadow mode — Lon always re-parses.
  // densable: if (o && o !== G0e && !e_d(o)) return n  (G0e ≈ PARSE_ABORTED)
  const root = await parseCommandRaw(input.command)
  if (
    root &&
    root !== PARSE_ABORTED &&
    typeof root === 'object' &&
    'type' in root
  ) {
    if (
      !astHasDeferredBackgroundOperator(
        root as {
          type: string
          children: readonly { type: string; children: readonly unknown[] }[]
        },
      )
    ) {
      // Clean parse with no deferred `&` — keep the allow (covers `&&` digraphs).
      return result
    }
  } else if (
    root === null &&
    !hasBareBackgroundOperatorHeuristic(input.command)
  ) {
    // Parser unavailable (feature off / load fail) and no bare `&` after digraph
    // strip — keep allow. densable always has AST; we fail open only for digraphs.
    return result
  }
  // PARSE_ABORTED / ERROR / bare `&` present → force ask.
  const decisionReason: PermissionDecisionReason = {
    type: 'safetyCheck',
    reason:
      'This command uses the `&` background operator, which defers execution past approval-time safety checks. Approve only if you trust it.',
    classifierApprovable: false,
    circuitBreaker: 'backgroundOperator',
  }
  return {
    behavior: 'ask',
    decisionReason,
    message: createPermissionRequestMessage(BASH_TOOL_NAME, decisionReason),
    suggestions: [],
  }
}

/**
 * SEA #1124 (`FSr` / `Wcn` @290117751): collect output redirections (`>`, `>>`,
 * `&>`, `&>>`) from an AST (even when `too-complex` due to a subshell) so
 * `Edit(path)` deny rules still block the redirect instead of falling back to ask.
 */
/** @internal exported for unit tests */
export function checkTooComplexRedirectDeny(
  astRoot: Node | null,
  command: string,
  toolPermissionContext: ToolPermissionContext,
): PermissionResult | null {
  if (!astRoot) return null
  const redirections: Array<{ target: string; operator: '>' | '>>' }> = []
  const stack: Node[] = [astRoot]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === 'file_redirect') {
      let op: '>' | '>>' | null = null
      let target: string | null = null
      for (const ch of node.children) {
        if (!ch) continue
        if (ch.type === '>' || ch.type === '&>' || ch.type === '>|') {
          op = '>'
        } else if (ch.type === '>>' || ch.type === '&>>') {
          op = '>>'
        } else if (
          ch.type === 'word' ||
          ch.type === 'string' ||
          ch.type === 'raw_string'
        ) {
          target = ch.text.replace(/^['"]|['"]$/g, '')
        }
      }
      if (op && target) {
        redirections.push({ target, operator: op })
      }
      continue
    }
    for (const ch of node.children) {
      if (ch) stack.push(ch)
    }
  }
  if (redirections.length === 0) return null
  const redirResult = validateOutputRedirections(
    redirections,
    getCwd(),
    toolPermissionContext,
    commandHasAnyCd(command),
  )
  return redirResult.behavior === 'deny' ? redirResult : null
}

/**
 * SEA #1122 (`Vpn` @290162585): do not auto-allow a command that reads a
 * variable assigned earlier in the same command.
 * @internal exported for unit tests
 */
export function applyAssignedVariableGate(
  command: string,
  result: PermissionResult,
  astResult: ParseForSecurityResult | undefined,
): PermissionResult {
  if (astResult?.kind !== 'simple') return result
  const hasAssignedRead = astResult.usesAssignedValue === true
  if (!hasAssignedRead) return result
  const isExactRule =
    result.decisionReason?.type === 'rule' &&
    result.decisionReason.rule.ruleValue.ruleContent === command.trim()
  const isSandboxAutoAllow =
    result.decisionReason?.type === 'other' &&
    result.decisionReason.reason ===
      'Auto-allowed with sandbox (autoAllowBashIfSandboxed enabled)'
  if (isExactRule || isSandboxAutoAllow) return result
  if (result.behavior === 'ask') {
    return { ...result, suggestions: [] }
  }
  if (result.behavior !== 'allow') {
    return result
  }
  const decisionReason: PermissionDecisionReason = {
    type: 'other',
    reason: "A variable set in this command can't be checked before it runs",
    bashMissKind: 'assigned-variable',
  }
  return {
    behavior: 'ask',
    decisionReason,
    message: createPermissionRequestMessage(BASH_TOOL_NAME, decisionReason),
    suggestions: [],
  }
}

/**
 * The main implementation to check if we need to ask for user permission to call BashTool with a given input
 */
/**
 * Official 2.1.321 #1848 (`ANo`):
 * When `dangerouslyDisableSandbox: true` is set and the command would
 * otherwise run inside the sandbox, never auto-allow a read-only (or
 * passthrough) command outside the sandbox — always force an interactive ask
 * with `decisionReason: { type: 'sandboxOverride', reason: 'dangerouslyDisableSandbox' }`.
 */
export function enforceDangerouslyDisableSandboxAsk(
  input: BashToolInput,
  result: PermissionResult,
): PermissionResult {
  if (
    !input.dangerouslyDisableSandbox ||
    result.behavior === 'deny' ||
    result.decisionReason?.type === 'sandboxOverride' ||
    shouldUseSandbox(input) ||
    !shouldUseSandbox({ ...input, dangerouslyDisableSandbox: false })
  ) {
    return result
  }
  if (result.behavior === 'allow' || result.behavior === 'passthrough') {
    return {
      behavior: 'ask',
      decisionReason: {
        type: 'sandboxOverride',
        reason: 'dangerouslyDisableSandbox',
      },
      message: 'Run outside of the sandbox',
    }
  }
  return result
}

/**
 * Official 2.1.321 #1849 (`Dnt`):
 * Walk subcommands in a compound command tracking candidate working directories
 * across `cd`, `chdir`, `pushd`, and `popd` (including `cd -`, `pushd -n`,
 * `popd -n`, directory stack) and validate subsequent subcommands against every
 * candidate directory so file writes or deny-ruled paths relative to a changed
 * folder cannot slip through unprompted.
 */
export function checkCompoundDirectoryChangesPathConstraints(
  subcommands: readonly string[],
  astCommandsByIdx: readonly (SimpleCommand | undefined)[],
  initialCwd: string,
  toolPermissionContext: ToolPermissionContext,
): PermissionResult | null {
  const candidateDirs = new Set<string>([initialCwd])
  let currentCwd: string | undefined = initialCwd
  let prevCwd: string | undefined
  const dirStack: Array<string | undefined> = []
  let firstAsk: PermissionResult | null = null

  for (let i = 0; i < subcommands.length; i++) {
    const subText = subcommands[i]!
    const astCmd = astCommandsByIdx[i]
    const rawArgv = astCmd?.argv ?? argvTokensForDeny(subText)
    const argv = stripWrappersFromArgv(rawArgv)
    const cmdName = argv[0]?.replace(/^.*[\\/]/, '')

    if (
      cmdName === 'cd' ||
      cmdName === 'chdir' ||
      cmdName === 'pushd' ||
      cmdName === 'popd'
    ) {
      const args = argv.slice(1)
      const positionals = args.filter(
        a => a !== '--' && (a === '-' || !a.startsWith('-')),
      )
      const target =
        positionals.length === 1
          ? positionals[0]
          : positionals.length === 0 &&
              (cmdName === 'cd' || cmdName === 'chdir')
            ? '~'
            : undefined
      const nonStdFlags = args.filter(
        a =>
          a !== '--' && a !== '-' && a.startsWith('-') && !/^-[PLe@]+$/.test(a),
      )
      if (
        (cmdName === 'pushd' || cmdName === 'popd') &&
        nonStdFlags.length === 1 &&
        nonStdFlags[0] === '-n'
      ) {
        continue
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
            ? positionals.length === 0 && dirStack.length > 0
              ? { dir: dirStack.pop() }
              : undefined
            : target === '-' && prevCwd !== undefined
              ? { dir: prevCwd }
              : undefined
          : undefined

      if (stackSwap !== undefined) {
        const old = currentCwd
        currentCwd = stackSwap.dir
        prevCwd = old
      } else if (isStaticTarget && target !== undefined) {
        if (cmdName === 'pushd') dirStack.push(currentCwd)
        prevCwd = currentCwd
        const expanded = expandTilde(target)
        candidateDirs.add(resolvePath(initialCwd, expanded))
        if (currentCwd !== undefined) {
          currentCwd = resolvePath(currentCwd, expanded)
          candidateDirs.add(currentCwd)
        }
      } else {
        if (cmdName === 'pushd') dirStack.push(currentCwd)
        prevCwd = currentCwd
        currentCwd = undefined
      }
      continue
    }

    if (candidateDirs.size > 1) {
      for (const candidateCwd of candidateDirs) {
        if (candidateCwd === initialCwd) continue
        const res = checkPathConstraints(
          { command: subText },
          candidateCwd,
          toolPermissionContext,
          false,
          astCmd?.redirects,
          astCmd ? [astCmd] : undefined,
        )
        if (res.behavior === 'deny') return res
        if (res.behavior === 'ask') {
          const isDangerousRemoval =
            res.decisionReason?.type === 'safetyCheck' &&
            res.decisionReason.circuitBreaker === 'dangerousRemoval'
          if (isDangerousRemoval) {
            return res
          }
          if (firstAsk === null) {
            firstAsk = res
          }
        }
      }
    }
  }
  return firstAsk
}

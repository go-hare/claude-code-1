import type { z } from 'zod/v4'
import type { ToolPermissionContext } from 'src/Tool.js'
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
import { resolve as resolvePath } from 'path'
import { getCwd } from 'src/utils/cwd.js'
import { expandTilde } from 'src/utils/permissions/pathValidation.js'
import { isStdinCodeInterpreterArgv } from 'src/utils/permissions/outsideReads.js'
import type {
  PermissionDecisionReason,
  PermissionResult,
} from 'src/utils/permissions/PermissionResult.js'
import type { PermissionRule } from 'src/utils/permissions/PermissionRule.js'
import { createPermissionRequestMessage } from 'src/utils/permissions/permissions.js'
import { SandboxManager } from 'src/utils/sandbox/sandbox-adapter.js'
import type { BashTool } from '../BashTool.js'
import {
  checkPathConstraints,
  validateOutputRedirections,
} from '../pathValidation.js'
import { shouldUseSandbox } from '../shouldUseSandbox.js'
import { BASH_TOOL_NAME } from '../toolName.js'
import {
  dangerousRemovalAsk,
  extractBareEnvAssignmentNames,
  hasUnsafeBareEnvAssignment,
  hasUnsafeEnvVarPrefix,
} from './constantsAndEnv.js'
import {
  argvTokensForDeny,
  commandHasAnyCd,
  stripWrappersFromArgv,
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
  input: z.infer<typeof BashTool.inputSchema>,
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

/**
 * Checks if a command should be auto-allowed when sandboxed.
 * Returns early if there are explicit deny/ask rules that should be respected.
 *
 * NOTE: This function should only be called when sandboxing and auto-allow are enabled.
 *
 * @param input - The bash tool input
 * @param toolPermissionContext - The permission context
 * @returns PermissionResult with:
 *   - deny/ask if explicit rule exists (exact or prefix)
 *   - allow if no explicit rules (sandbox auto-allow applies)
 *   - passthrough should not occur since we're in auto-allow mode
 */
export function checkSandboxAutoAllow(
  input: z.infer<typeof BashTool.inputSchema>,
  toolPermissionContext: ToolPermissionContext,
): PermissionResult {
  const command = input.command.trim()

  // Check for explicit deny/ask rules on the full command (exact + prefix)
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

  // SECURITY: For compound commands, check each subcommand against deny/ask
  // rules. Prefix rules like Bash(rm:*) won't match the full compound command
  // (e.g., "echo hello && rm -rf /" doesn't start with "rm"), so we must
  // check each subcommand individually.
  // IMPORTANT: Subcommand deny checks must run BEFORE full-command ask returns.
  // Otherwise a wildcard ask rule matching the full command (e.g., Bash(*echo*))
  // would return 'ask' before a prefix deny rule on a subcommand (e.g., Bash(rm:*))
  // gets checked, downgrading a deny to an ask.
  const subcommands = splitCommand(command)
  if (subcommands.length > 1) {
    let firstAskRule: PermissionRule | undefined
    for (const sub of subcommands) {
      const subResult = matchingRulesForInput(
        { command: sub },
        toolPermissionContext,
        'prefix',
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
      firstAskRule ??= subResult.matchingAskRules[0]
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
  }

  // Full-command ask check (after all deny sources have been exhausted)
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
  // Official 2.1.326 #306/#231 (`Lpt` @295803007): never sandbox-auto-allow
  // commands with unsafe env-var prefixes, `+=` appends, non-allowlisted bare
  // env assignments, or `/dev/tcp`/`/dev/udp` redirects.
  const sandboxBareAssignNames = extractBareEnvAssignmentNames(command)
  if (
    hasUnsafeBareEnvAssignment(sandboxBareAssignNames, true) ||
    subcommands.some(sub => hasUnsafeEnvVarPrefix(sub)) ||
    /\/dev\/(?:tcp|udp)\//.test(command)
  ) {
    return {
      behavior: 'passthrough',
      message:
        'Command sets environment variables or opens a network device and cannot be sandbox auto-allowed',
    }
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

/**
 * Early-exit deny enforcement for the AST too-complex and checkSemantics
 * paths. Returns the exact-match result if non-passthrough (deny/ask/allow),
 * then checks prefix/wildcard deny rules. Returns null if neither matched,
 * meaning the caller should fall through to ask. Extracted to keep
 * bashToolHasPermission under Bun's feature() DCE complexity threshold.
 */
export function checkEarlyExitDeny(
  input: z.infer<typeof BashTool.inputSchema>,
  toolPermissionContext: ToolPermissionContext,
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
  input: z.infer<typeof BashTool.inputSchema>,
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
  input: z.infer<typeof BashTool.inputSchema>,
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
  input: z.infer<typeof BashTool.inputSchema>,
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

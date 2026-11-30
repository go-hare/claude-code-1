import type { z } from 'zod/v4'
import type { ToolPermissionContext } from 'src/Tool.js'
import type { SimpleCommand } from 'src/utils/bash/ast.js'
import {
  type CommandPrefixResult,
  extractOutputRedirections,
  splitCommand_DEPRECATED,
} from 'src/utils/bash/commands.js'
import { tryParseShellCommand } from 'src/utils/bash/shellQuote.js'
import { getCwd } from 'src/utils/cwd.js'
import { isCommandInjectionCheckDisabled } from 'src/utils/residualFinalEnvGates.js'
import {
  buildOutsideReadUnanalyzableAsk,
  checkBashArgvUnderOutsideReadsBlock,
  isOutsideReadsBlockedReason,
} from 'src/utils/permissions/outsideReads.js'
import type {
  PermissionDecisionReason,
  PermissionResult,
} from 'src/utils/permissions/PermissionResult.js'
import type { PermissionRule } from 'src/utils/permissions/PermissionRule.js'
import {
  createPermissionRequestMessage,
  getRuleByContentsForTool,
} from 'src/utils/permissions/permissions.js'
import {
  parsePermissionRule,
  type ShellPermissionRule,
  matchWildcardPattern as sharedMatchWildcardPattern,
  permissionRuleExtractPrefix as sharedPermissionRuleExtractPrefix,
} from 'src/utils/permissions/shellRuleMatching.js'
import { SandboxManager } from 'src/utils/sandbox/sandbox-adapter.js'
import { BashTool } from '../BashTool.js'
import { bashCommandIsSafeAsync_DEPRECATED } from '../bashSecurity.js'
import { checkPermissionMode } from '../modeValidation.js'
import {
  checkPathConstraints,
  SUPPORTED_PATH_COMMANDS,
} from '../pathValidation.js'
import { expandSafeDoubleQuotedPwd } from '../readOnlyValidation.js'
import { checkSedConstraints } from '../sedValidation.js'
import { shouldUseSandbox } from '../shouldUseSandbox.js'
import {
  basenameCommand,
  extractBareEnvAssignmentNames,
  hasUnsafeBareEnvAssignment,
  hasUnsafeEnvVarPrefix,
  stripAllLeadingEnvVars,
} from './constantsAndEnv.js'
import { isSandboxFencingOutsideReadsForCall } from './outsideReadsHelpers.js'
import {
  argvTokensForDeny,
  eutPeelArgv,
  stripSafeWrappers,
  suggestionForExactCommand,
  suggestionForPrefix,
} from './wrapperStripping.js'

const bashCommandIsSafeAsync = bashCommandIsSafeAsync_DEPRECATED
const splitCommand = splitCommand_DEPRECATED

/**
 * Extract prefix from legacy :* syntax (e.g., "npm:*" -> "npm")
 * Delegates to shared implementation.
 */
export const permissionRuleExtractPrefix = sharedPermissionRuleExtractPrefix

/**
 * Match a command against a wildcard pattern (case-sensitive for Bash).
 * Delegates to shared implementation.
 */
export function matchWildcardPattern(
  pattern: string,
  command: string,
): boolean {
  return sharedMatchWildcardPattern(pattern, command)
}

/**
 * Parse a permission rule into a structured rule object.
 * Delegates to shared implementation.
 */
export const bashPermissionRule: (
  permissionRule: string,
) => ShellPermissionRule = parsePermissionRule

// Official 2.1.323 `SSr` (#2018, #2021): block Bash allow rules with an
// attached wildcard (no space before `*`, e.g. `Bash(ls*)`, `Bash(NODE_ENV*)`,
// `Bash(sudo -nu foo ls*)`) when the matched token extends into an assignment,
// shell syntax, or a different command/variable rather than a safe path suffix.
const ATTACHED_WILDCARD_SAFE_CHARS = String.raw`\p{L}\p{M}\p{N}_.+\-:@%,~`

const ATTACHED_WILDCARD_SAFE_TAIL_RE = new RegExp(
  `^[${ATTACHED_WILDCARD_SAFE_CHARS}/]*$`,
  'u',
)

const ATTACHED_WILDCARD_PATH_START_RE = new RegExp(
  `^(?:['"]|(?!\\d+<)[${ATTACHED_WILDCARD_SAFE_CHARS}]*[</])`,
  'u',
)

const SHELL_TOKEN_UNIT_RE_SRC = String.raw`(?:\\.|[^\\ '"]|'[^']*'|"(?:\\.|[^"\\])*")*`

const SHELL_TOKEN_PREFIX_RE = new RegExp(
  `^(?:${SHELL_TOKEN_UNIT_RE_SRC} )*`,
  's',
)

const SHELL_SINGLE_TOKEN_RE = new RegExp(`^${SHELL_TOKEN_UNIT_RE_SRC}$`, 's')

const SHELL_TOKEN_SCAN_RE = new RegExp(
  SHELL_TOKEN_UNIT_RE_SRC.replace(/\*$/, '+'),
  'gs',
)

export function isAttachedWildcardAllowBlocked(
  pattern: string,
  command: string,
): boolean {
  const literalPrefix = (/^(?:\\[*\\]|[^*])*/.exec(pattern.trim())?.[0] ?? '')
    .replace(/\\([*\\])/g, '$1')
    .replace(/[ \t]+/g, ' ')
    .replace(/^(?:xargs )+(?!-)/, '')
  const normalizedCmd = command
    .replace(/[ \t]+/g, ' ')
    .replace(/^(?:xargs )+(?!-)/, '')
  const attachedHead = literalPrefix.slice(
    SHELL_TOKEN_PREFIX_RE.exec(literalPrefix)?.[0].length ?? 0,
  )
  if (
    attachedHead === '' ||
    attachedHead.includes('=') ||
    !normalizedCmd.startsWith(literalPrefix)
  ) {
    return false
  }
  const rest = normalizedCmd.slice(literalPrefix.length)
  const firstWordRest = SHELL_SINGLE_TOKEN_RE.test(attachedHead)
    ? rest.replace(/ .*/s, '')
    : rest
  const combinedWord = attachedHead + firstWordRest
  // Official 2.1.325 #2327 (`SSr`): if the literal prefix names a bare command
  // (no `/` in `attachedHead`, e.g. `Bash(git*)`) and the matched extension
  // introduces `/` or `<` (e.g. `git/evil` or `git<in`), do NOT exempt it as a
  // path prefix — it runs a different program or attaches a redirect to argv[0].
  const headIsAlreadyPath = attachedHead.includes('/')
  if (firstWordRest === '') {
    return false
  }
  const prefixTokens = argvTokensForDeny(literalPrefix)
  const wrapperIdx = prefixTokens.findLastIndex(
    (tok, idx) =>
      idx < prefixTokens.length - 1 &&
      /^(?:env|sudo)$/.test(basenameCommand(tok)),
  )
  if (
    wrapperIdx < 0 &&
    headIsAlreadyPath &&
    ATTACHED_WILDCARD_PATH_START_RE.test(combinedWord) &&
    ATTACHED_WILDCARD_SAFE_TAIL_RE.test(firstWordRest)
  ) {
    return false
  }
  return [false, true].some(wide => {
    const peeled = eutPeelArgv(prefixTokens.slice(Math.max(wrapperIdx, 0)), {
      wide,
    })
    return (
      peeled.length <= 1 &&
      literalPrefix
        .replace(/['"\\]/g, '')
        .endsWith((peeled[0] ?? '').replace(/['"\\]/g, ''))
    )
  })
}

function expandSafePwdInAstCommand(
  astCommand: SimpleCommand,
  rawCommand: string,
  expandedCmd: string,
  effectiveCwd: string,
): SimpleCommand {
  const pwdMatches = [...rawCommand.matchAll(/"\$PWD((?:\/[^"$`\\\r\n]*)?)"/g)]
  const allowedSuffixes = new Set(pwdMatches.map(m => m[1] ?? ''))
  const canMapTrackedVarPlaceholder =
    !rawCommand.includes('__TRACKED_VAR__') &&
    !rawCommand.replace(/"\$PWD(?:\/[^"$`\\\r\n]*)?"/g, '').includes('$')

  const expandedArgv = astCommand.argv.map(arg => {
    const direct = arg.match(/^(?:"?)\$PWD((?:\/[^"$`\\\r\n]*)?)(?:"?)$/)
    if (direct && arg.startsWith('"') === arg.endsWith('"')) {
      return `${effectiveCwd}${direct[1] ?? ''}`
    }
    if (canMapTrackedVarPlaceholder) {
      const placeholder = arg.match(/^__TRACKED_VAR__((?:\/[^"$`\\\r\n]*)?)$/)
      if (placeholder && allowedSuffixes.has(placeholder[1] ?? '')) {
        return `${effectiveCwd}${placeholder[1] ?? ''}`
      }
    }
    return arg
  })
  return {
    ...astCommand,
    argv: expandedArgv,
    text: expandedCmd,
  }
}

function filterRulesByContentsMatchingInput(
  input: z.infer<typeof BashTool.inputSchema>,
  rules: Map<string, PermissionRule>,
  matchMode: 'exact' | 'prefix',
  {
    stripAllEnvVars = false,
    skipCompoundCheck = false,
    astCommand,
    ruleBehavior,
  }: {
    stripAllEnvVars?: boolean
    skipCompoundCheck?: boolean
    astCommand?: SimpleCommand
    ruleBehavior?: 'deny' | 'ask' | 'allow'
  } = {},
): PermissionRule[] {
  const command = input.command.trim()

  // Strip output redirections for permission matching
  // This allows rules like Bash(python:*) to match "python script.py > output.txt"
  // Security validation of redirection targets happens separately in checkPathConstraints
  const commandWithoutRedirections =
    extractOutputRedirections(command).commandWithoutRedirections

  // For exact matching, try both the original command (to preserve quotes)
  // and the command without redirections (to allow rules without redirections to match)
  // For prefix matching, only use the command without redirections
  const commandsForMatching =
    matchMode === 'exact'
      ? [command, commandWithoutRedirections]
      : [commandWithoutRedirections]

  // Strip safe wrapper commands (timeout, time, nice, nohup) and env vars for matching
  // This allows rules like Bash(npm install:*) to match "timeout 10 npm install foo"
  // or "GOOS=linux go build"
  const commandsToTry = commandsForMatching.flatMap(cmd => {
    const strippedCommand = stripSafeWrappers(cmd)
    return strippedCommand !== cmd ? [cmd, strippedCommand] : [cmd]
  })

  // SECURITY: For deny/ask rules (#1731 `z5`), dequote and reconstruct argv
  // (using AST argv when available, or shell-quote tokens) so commands with
  // quoted words like `"git" "push"`, `r'm' -rf /`, or `curl "-X" POST` cannot
  // bypass deny or ask rules, and iteratively strip env vars + wrappers.
  if (stripAllEnvVars) {
    const seen = new Set(commandsToTry)
    const addCandidate = (candidate: string): void => {
      if (candidate && !seen.has(candidate)) {
        commandsToTry.push(candidate)
        seen.add(candidate)
      }
    }
    const rawArgv =
      astCommand?.argv ?? argvTokensForDeny(commandWithoutRedirections)
    // Official 2.1.323 #2020: peel both narrow and wide (combined short flags
    // like `sudo -nu root`, `sudo VAR=val`, `env`, `doas`, `strace`, `unshare`)
    // so deny & ask rules catch wrapped commands.
    const wideRawArgv =
      matchMode === 'exact' ||
      (astCommand === undefined &&
        (/[`(){};|&<>#]|[^\S ]|\$['"]/.test(
          command.replace(/\$\{\w+\}/g, '$V'),
        ) ||
          command.replace(SHELL_TOKEN_SCAN_RE, '').trim() !== ''))
        ? []
        : (astCommand?.argv ?? command.match(SHELL_TOKEN_SCAN_RE) ?? [])
    const peeledNarrow = eutPeelArgv(rawArgv)
    const peeledWide = eutPeelArgv(wideRawArgv, { wide: true })
    const peelPairs: Array<[string[], string[]]> = [[rawArgv, peeledNarrow]]
    if (peeledWide.join(' ') !== peeledNarrow.join(' ')) {
      peelPairs.push([wideRawArgv, peeledWide])
    }
    for (const [origArgv, peeled] of peelPairs) {
      if (
        peeled.length > 0 &&
        (astCommand !== undefined ||
          peeled[0] !== origArgv[0] ||
          splitCommand(commandWithoutRedirections).length === 1)
      ) {
        addCandidate(peeled.join(' '))
        if (peeled[0] !== origArgv[0]) {
          addCandidate(origArgv.join(' '))
        }
      }
      const firstBase = peeled[0] ? basenameCommand(peeled[0]) : undefined
      if (firstBase && firstBase !== peeled[0]) {
        addCandidate([firstBase, ...peeled.slice(1)].join(' '))
      }
    }
    // Official 2.1.325 #2325 (`S6t` @290090000): unescape backslash-escaped
    // horizontal whitespace (e.g. `rm\ -rf`) for deny/ask matching.
    if (/\\[ \t]/.test(commandWithoutRedirections)) {
      addCandidate(commandWithoutRedirections.replace(/\\([ \t])/g, '$1'))
    }
    // Also unquote space-separated tokens when ruleBehavior is deny/ask and
    // raw command had quotes/escapes inside words (e.g. `git "push" --force`).
    if (
      (ruleBehavior === 'deny' || ruleBehavior === 'ask') &&
      /['"\\]/.test(commandWithoutRedirections) &&
      rawArgv.length > 0
    ) {
      addCandidate(rawArgv.join(' '))
    }
    let startIdx = 0

    // Iterate until no new candidates are produced (fixed-point)
    while (startIdx < commandsToTry.length) {
      const endIdx = commandsToTry.length
      for (let i = startIdx; i < endIdx; i++) {
        const cmd = commandsToTry[i]
        if (!cmd) {
          continue
        }
        // Try stripping env vars
        addCandidate(stripAllLeadingEnvVars(cmd))
        // Try stripping safe wrappers
        addCandidate(stripSafeWrappers(cmd))
      }
      startIdx = endIdx
    }
  }

  // Precompute compound-command status for each candidate to avoid re-parsing
  // inside the rule filter loop (which would scale splitCommand calls with
  // rules.length × commandsToTry.length). The compound check only applies to
  // prefix/wildcard matching in 'prefix' mode, and only for allow rules.
  // SECURITY: deny/ask rules must match compound commands so they can't be
  // bypassed by wrapping a denied command in a compound expression.
  const isCompoundCommand = new Map<string, boolean>()
  if (matchMode === 'prefix' && !skipCompoundCheck) {
    for (const cmd of commandsToTry) {
      if (!isCompoundCommand.has(cmd)) {
        isCompoundCommand.set(cmd, splitCommand(cmd).length > 1)
      }
    }
  }

  const isDenyOrAsk = ruleBehavior === 'deny' || ruleBehavior === 'ask'

  return Array.from(rules.entries())
    .filter(([ruleContent]) => {
      const bashRule = bashPermissionRule(ruleContent)

      return commandsToTry.some(cmdToMatch => {
        switch (bashRule.type) {
          case 'exact':
            return bashRule.command === cmdToMatch
          case 'prefix': {
            const normPrefix = bashRule.prefix.replace(/[ \t]+/g, ' ')
            const normCmd = cmdToMatch.replace(/[ \t]+/g, ' ')
            switch (matchMode) {
              // In 'exact' mode, only return true if the command exactly matches the prefix rule
              case 'exact':
                return normPrefix === normCmd
              case 'prefix': {
                // SECURITY: Don't allow allow-prefix rules to match compound commands.
                // Official 2.1.325 #2325: deny and ask rules MUST still match compound
                // commands so wrapping a denied command cannot bypass deny/ask rules.
                if (!isDenyOrAsk && isCompoundCommand.get(cmdToMatch)) {
                  return false
                }
                // Official 2.1.325 #2327: an allow prefix rule `Bash(foo:*)` must NOT
                // match when argv[0] ends with an escaped space (`foo\ bar`) or differs
                // from the program named by the rule.
                if (
                  !isDenyOrAsk &&
                  /^[^\s]*\\ /.test(normCmd) &&
                  !normPrefix.includes('\\ ')
                ) {
                  return false
                }
                // Ensure word boundary: prefix must be followed by space or end of string
                // This prevents "ls:*" from matching "lsof" or "lsattr"
                if (normCmd === normPrefix) {
                  return true
                }
                if (normCmd.startsWith(normPrefix + ' ')) {
                  return true
                }
                // Also match "xargs <prefix>" for bare xargs with no flags.
                // This allows Bash(grep:*) to match "xargs grep pattern",
                // and deny rules like Bash(rm:*) to block "xargs rm file".
                // Natural word-boundary: "xargs -n1 grep" does NOT start with
                // "xargs grep " so flagged xargs invocations are not matched.
                const xargsPrefix = 'xargs ' + normPrefix
                if (normCmd === xargsPrefix) {
                  return true
                }
                return normCmd.startsWith(xargsPrefix + ' ')
              }
            }
          }
          case 'wildcard':
            // SECURITY FIX: In exact match mode, wildcards must NOT match because we're
            // checking the full unparsed command. Wildcard matching on unparsed commands
            // allows "foo *" to match "foo arg && curl evil.com" since .* matches operators.
            // Wildcards should only match after splitting into individual subcommands.
            if (matchMode === 'exact') {
              return false
            }
            // SECURITY: Same as for prefix rules, don't allow wildcard allow rules to match
            // compound commands in prefix mode, while deny/ask rules still apply (#2325).
            if (!isDenyOrAsk && isCompoundCommand.get(cmdToMatch)) {
              return false
            }
            // Official 2.1.323 #2018 & #2021 + 2.1.325 #2327 (`SSr`): block attached-wildcard
            // allow rules when the wildcard extends the program name or runs a different program.
            if (
              !isDenyOrAsk &&
              isAttachedWildcardAllowBlocked(bashRule.pattern, cmdToMatch)
            ) {
              return false
            }
            // In prefix mode (after splitting), wildcards can safely match subcommands.
            // Official 2.1.325 #2325: for deny/ask wildcard rules, also match `xargs <pattern>`.
            if (matchWildcardPattern(bashRule.pattern, cmdToMatch)) {
              return true
            }
            return (
              isDenyOrAsk &&
              matchWildcardPattern(`xargs ${bashRule.pattern}`, cmdToMatch)
            )
        }
      })
    })
    .map(([, rule]) => rule)
}

export function matchingRulesForInput(
  input: z.infer<typeof BashTool.inputSchema>,
  toolPermissionContext: ToolPermissionContext,
  matchMode: 'exact' | 'prefix',
  {
    skipCompoundCheck = false,
    astCommand,
  }: { skipCompoundCheck?: boolean; astCommand?: SimpleCommand } = {},
) {
  const denyRuleByContents = getRuleByContentsForTool(
    toolPermissionContext,
    BashTool,
    'deny',
  )
  // SECURITY: Deny/ask rules use aggressive env var stripping & argv dequoting (#1731)
  // so that `FOO=bar denied_command` or `"git" "push"` still matches rules.
  const matchingDenyRules = filterRulesByContentsMatchingInput(
    input,
    denyRuleByContents,
    matchMode,
    {
      stripAllEnvVars: true,
      skipCompoundCheck: true,
      astCommand,
      ruleBehavior: 'deny',
    },
  )

  const askRuleByContents = getRuleByContentsForTool(
    toolPermissionContext,
    BashTool,
    'ask',
  )
  const matchingAskRules = filterRulesByContentsMatchingInput(
    input,
    askRuleByContents,
    matchMode,
    {
      stripAllEnvVars: true,
      skipCompoundCheck: true,
      astCommand,
      ruleBehavior: 'ask',
    },
  )

  const allowRuleByContents = getRuleByContentsForTool(
    toolPermissionContext,
    BashTool,
    'allow',
  )
  const matchingAllowRules = filterRulesByContentsMatchingInput(
    input,
    allowRuleByContents,
    matchMode,
    { skipCompoundCheck, astCommand, ruleBehavior: 'allow' },
  )

  return {
    matchingDenyRules,
    matchingAskRules,
    matchingAllowRules,
  }
}

/**
 * Checks if the subcommand is an exact match for a permission rule
 */
export const bashToolCheckExactMatchPermission = (
  input: z.infer<typeof BashTool.inputSchema>,
  toolPermissionContext: ToolPermissionContext,
  astCommand?: SimpleCommand,
): PermissionResult => {
  const command = input.command.trim()
  const { matchingDenyRules, matchingAskRules, matchingAllowRules } =
    matchingRulesForInput(input, toolPermissionContext, 'exact', { astCommand })

  // 1. Deny if exact command was denied
  if (matchingDenyRules[0] !== undefined) {
    return {
      behavior: 'deny',
      message: `Permission to use ${BashTool.name} with command ${command} has been denied.`,
      decisionReason: {
        type: 'rule',
        rule: matchingDenyRules[0],
      },
    }
  }

  // 2. Ask if exact command was in ask rules
  if (matchingAskRules[0] !== undefined) {
    return {
      behavior: 'ask',
      message: createPermissionRequestMessage(BashTool.name),
      decisionReason: {
        type: 'rule',
        rule: matchingAskRules[0],
      },
    }
  }

  // 3. Allow if exact command was allowed
  if (matchingAllowRules[0] !== undefined) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'rule',
        rule: matchingAllowRules[0],
      },
    }
  }

  // 4. Otherwise, passthrough
  const decisionReason = {
    type: 'other' as const,
    reason: 'This command requires approval',
    bashMissKind: 'no-rule-match',
  }
  return {
    behavior: 'passthrough',
    message: createPermissionRequestMessage(BashTool.name, decisionReason),
    decisionReason,
    // Suggest exact match rule to user
    // this may be overridden by prefix suggestions in `checkCommandAndSuggestRules()`
    suggestions: suggestionForExactCommand(command),
  }
}

export const bashToolCheckPermission = (
  input: z.infer<typeof BashTool.inputSchema>,
  toolPermissionContext: ToolPermissionContext,
  compoundCommandHasCd?: boolean,
  astCommand?: SimpleCommand,
  cwdOverride?: string,
): PermissionResult => {
  const command = input.command.trim()

  // densable ZRu runs only at Shell.exec (bash + agentWorktree), not on the
  // permission path. Do not early-deny here — densable has no equivalent.

  // 1. Check exact match first
  const exactMatchResult = bashToolCheckExactMatchPermission(
    input,
    toolPermissionContext,
    astCommand,
  )

  // 1a. Deny immediately if exact command has a deny rule.
  // #1809 (`K4n`): defer ALL exact ask rules (regardless of source) until
  // after step 2a `matchingDenyRules` so a projectSettings/userSettings/session
  // exact ask rule cannot downgrade a broader prefix/wildcard deny rule.
  if (exactMatchResult.behavior === 'deny') {
    return exactMatchResult
  }

  // 2. Find all matching rules (prefix or exact)
  // SECURITY FIX: Check Bash deny/ask rules BEFORE path constraints to prevent bypass
  // via absolute paths outside the project directory (HackerOne report)
  // When AST-parsed, the subcommand is already atomic — skip the legacy
  // splitCommand re-check that misparses mid-word # as compound.
  const { matchingDenyRules, matchingAskRules, matchingAllowRules } =
    matchingRulesForInput(input, toolPermissionContext, 'prefix', {
      skipCompoundCheck: astCommand !== undefined,
      astCommand,
    })

  // 2a. Deny if command has a deny rule
  if (matchingDenyRules[0] !== undefined) {
    return {
      behavior: 'deny',
      message: `Permission to use ${BashTool.name} with command ${command} has been denied.`,
      decisionReason: {
        type: 'rule',
        rule: matchingDenyRules[0],
      },
    }
  }

  // 2a2. Deferred exact ask rule (no prefix/wildcard deny matched).
  if (exactMatchResult.behavior === 'ask') {
    return exactMatchResult
  }

  // 2b. Ask if command has an ask rule
  if (matchingAskRules[0] !== undefined) {
    return {
      behavior: 'ask',
      message: createPermissionRequestMessage(BashTool.name),
      decisionReason: {
        type: 'rule',
        rule: matchingAskRules[0],
      },
    }
  }

  // 3. Check path constraints
  // This check comes after deny/ask rules so explicit rules take precedence.
  // Official 2.1.321 #1900: expand safe `"$PWD"` / `"$PWD/..."` to current cwd
  // when there is no `cd` in the compound command so read-only path checks
  // like `grep -r foo "$PWD/src"` don't spuriously prompt.
  // SECURITY: When `astCommand` exists, NEVER drop it to `undefined` (which
  // would fall back to shell-quote); clone and expand `$PWD` in `argv`.
  const effectiveCwd = cwdOverride ?? getCwd()
  const expandedCmd = !compoundCommandHasCd
    ? expandSafeDoubleQuotedPwd(input.command, effectiveCwd)
    : input.command
  const pathInput =
    expandedCmd !== input.command ? { ...input, command: expandedCmd } : input
  const pathAstCommands = astCommand
    ? [
        expandedCmd !== input.command
          ? expandSafePwdInAstCommand(
              astCommand,
              input.command,
              expandedCmd,
              effectiveCwd,
            )
          : astCommand,
      ]
    : undefined
  const pathResult = checkPathConstraints(
    pathInput,
    effectiveCwd,
    toolPermissionContext,
    compoundCommandHasCd,
    astCommand?.redirects,
    pathAstCommands,
  )
  if (pathResult.behavior === 'deny') {
    return pathResult
  }

  // Official 2.1.327 (#503 / #504, SEA `Pjo` + `KYr`):
  // Under `permissions.blockReadsOutsideWorkingDirectories`, inspect env-var
  // prefixes, interpreters (`python -c`, `node -e`, etc.), `xargs`, `git -C`,
  // and arbitrary command path arguments for Read/Edit deny rules (deny) and
  // outside-working-directory / dynamic reads (bypass-immune ask).
  const blockOutsideReads =
    toolPermissionContext.blockReadsOutsideWorkingDirectories === true
  if (blockOutsideReads) {
    const sandboxFenced = isSandboxFencingOutsideReadsForCall(
      input,
      toolPermissionContext,
    )
    if (hasUnsafeEnvVarPrefix(command, astCommand) && !sandboxFenced) {
      return buildOutsideReadUnanalyzableAsk(
        'An environment variable prefix that is not known to be safe cannot be checked against the read block',
      ) as unknown as PermissionResult
    }
    const argvForOutsideRead =
      astCommand?.argv ??
      (() => {
        const parsed = tryParseShellCommand(command)
        if (parsed.success) {
          const strTokens = parsed.tokens.filter(
            (t): t is string => typeof t === 'string',
          )
          if (strTokens.length > 0) return strTokens
        }
        return command.trim().split(/\s+/).filter(Boolean)
      })()
    const outsideReadResult = checkBashArgvUnderOutsideReadsBlock(
      argvForOutsideRead,
      effectiveCwd,
      toolPermissionContext,
      {
        hasCdInCompound: compoundCommandHasCd === true,
        sandboxFenced,
        knownPathHandledCommands: SUPPORTED_PATH_COMMANDS,
      },
    )
    if (outsideReadResult !== undefined) {
      if (outsideReadResult.behavior === 'deny') {
        return outsideReadResult as unknown as PermissionResult
      }
      if (
        pathResult.behavior !== 'ask' ||
        isOutsideReadsBlockedReason(outsideReadResult.decisionReason)
      ) {
        return outsideReadResult as unknown as PermissionResult
      }
    }
    // Official 2.1.327 (#503): under `permissions.blockReadsOutsideWorkingDirectories`,
    // run sed constraints BEFORE non-bypass-immune pathResult asks and BEFORE
    // exactMatchResult / matchingAllowRules so `Bash(sed *)`, `bypassPermissions`,
    // or `auto` cannot bypass non-allowlisted sed scripts.
    const sedConstraintResult = checkSedConstraints(
      input,
      toolPermissionContext,
    )
    if (sedConstraintResult.behavior !== 'passthrough') {
      return sedConstraintResult
    }
  }

  if (pathResult.behavior !== 'passthrough') {
    return pathResult
  }

  // 4. Allow if command had an exact match allow
  if (exactMatchResult.behavior === 'allow') {
    return exactMatchResult
  }

  // 5. Allow if command has an allow rule
  if (matchingAllowRules[0] !== undefined) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'rule',
        rule: matchingAllowRules[0],
      },
    }
  }

  // 5b. Check sed constraints (blocks dangerous sed operations before mode auto-allow)
  if (!blockOutsideReads) {
    const sedConstraintResult = checkSedConstraints(
      input,
      toolPermissionContext,
    )
    if (sedConstraintResult.behavior !== 'passthrough') {
      return sedConstraintResult
    }
  }

  // 6. Check for mode-specific permission handling
  const modeResult = checkPermissionMode(input, toolPermissionContext)
  if (modeResult.behavior !== 'passthrough') {
    return modeResult
  }

  // 7. Check read-only rules
  // Official 2.1.326 #306/#231 (`Pjo` @295801680): never auto-allow as
  // read-only when the command carries an unsafe env-var prefix, `+=` append,
  // or non-allowlisted bare env assignment.
  const bareAssignNames = extractBareEnvAssignmentNames(command)
  if (
    BashTool.isReadOnly(input) &&
    !hasUnsafeEnvVarPrefix(command) &&
    !hasUnsafeBareEnvAssignment(
      bareAssignNames,
      SandboxManager.isSandboxingEnabled() || shouldUseSandbox(input),
    )
  ) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Read-only command is allowed',
      },
    }
  }

  // 8. Passthrough since no rules match, will trigger permission prompt
  const decisionReason = {
    type: 'other' as const,
    reason: 'This command requires approval',
    bashMissKind: 'no-rule-match',
  }
  return {
    behavior: 'passthrough',
    message: createPermissionRequestMessage(BashTool.name, decisionReason),
    decisionReason,
    // Suggest exact match rule to user
    // this may be overridden by prefix suggestions in `checkCommandAndSuggestRules()`
    suggestions: suggestionForExactCommand(command),
  }
}

/**
 * Processes an individual subcommand and applies prefix checks & suggestions
 */
export async function checkCommandAndSuggestRules(
  input: z.infer<typeof BashTool.inputSchema>,
  toolPermissionContext: ToolPermissionContext,
  commandPrefixResult: CommandPrefixResult | null | undefined,
  compoundCommandHasCd?: boolean,
  astParseSucceeded?: boolean,
): Promise<PermissionResult> {
  // 1. Check exact match first (#1809: defer ALL exact ask rules so broader deny rules win)
  const exactMatchResult = bashToolCheckExactMatchPermission(
    input,
    toolPermissionContext,
  )
  if (exactMatchResult.behavior === 'deny') {
    return exactMatchResult
  }

  // 2. Check the command prefix
  const permissionResult = bashToolCheckPermission(
    input,
    toolPermissionContext,
    compoundCommandHasCd,
  )
  // 2a. Deny/ask from prefix & exact-rule resolution (do not bypass step 3
  // injection check for 'allow' — step 4 returns allow after step 3 passes)
  if (
    permissionResult.behavior === 'deny' ||
    permissionResult.behavior === 'ask'
  ) {
    return permissionResult
  }

  // 3. Ask for permission if command injection is detected. Skip when the
  // AST parse already succeeded — tree-sitter has verified there are no
  // hidden substitutions or structural tricks, so the legacy regex-based
  // validators (backslash-escaped operators, etc.) would only add FPs.
  if (!astParseSucceeded && !isCommandInjectionCheckDisabled()) {
    const safetyResult = await bashCommandIsSafeAsync(input.command)

    if (safetyResult.behavior !== 'passthrough') {
      const decisionReason: PermissionDecisionReason = {
        type: 'other' as const,
        reason:
          safetyResult.behavior === 'ask' && safetyResult.message
            ? safetyResult.message
            : 'This command contains patterns that could pose security risks and requires approval',
      }

      return {
        behavior: 'ask',
        message: createPermissionRequestMessage(BashTool.name, decisionReason),
        decisionReason,
        suggestions: [], // Don't suggest saving a potentially dangerous command
      }
    }
  }

  // 4. Allow if command was allowed
  if (permissionResult.behavior === 'allow') {
    return permissionResult
  }

  // 5. Suggest prefix if available, otherwise exact command
  const suggestedUpdates = commandPrefixResult?.commandPrefix
    ? suggestionForPrefix(commandPrefixResult.commandPrefix)
    : suggestionForExactCommand(input.command)

  return {
    ...permissionResult,
    suggestions: suggestedUpdates,
  }
}

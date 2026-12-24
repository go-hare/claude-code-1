import { z } from 'zod/v4'
import { mcpInfoFromString } from '../../services/mcp/mcpStringUtils.js'
import { lazySchema } from '../lazySchema.js'
import {
  isWindowsDrivePathWithoutParamName,
  parseMcpParamRuleContent,
  permissionRuleValueFromString,
  permissionRuleValueToString,
} from '../permissions/permissionRuleParser.js'
import { capitalize } from '../stringUtils.js'
import {
  getCustomValidation,
  isBashPrefixTool,
  isFilePatternTool,
} from './toolValidationConfig.js'

/**
 * Checks if a character at a given index is escaped (preceded by odd number of backslashes).
 */
function isEscaped(str: string, index: number): boolean {
  let backslashCount = 0
  let j = index - 1
  while (j >= 0 && str[j] === '\\') {
    backslashCount++
    j--
  }
  return backslashCount % 2 !== 0
}

/**
 * Counts unescaped occurrences of a character in a string.
 * A character is considered escaped if preceded by an odd number of backslashes.
 */
function countUnescapedChar(str: string, char: string): number {
  let count = 0
  for (let i = 0; i < str.length; i++) {
    if (str[i] === char && !isEscaped(str, i)) {
      count++
    }
  }
  return count
}

/**
 * Checks if a string contains unescaped empty parentheses "()".
 * Returns true only if both the "(" and ")" are unescaped and adjacent.
 */
function hasUnescapedEmptyParens(str: string): boolean {
  for (let i = 0; i < str.length - 1; i++) {
    if (str[i] === '(' && str[i + 1] === ')') {
      // Check if the opening paren is unescaped
      if (!isEscaped(str, i)) {
        return true
      }
    }
  }
  return false
}

/** densable 2.1.246 ln — unescaped `*` in a Bash rule token. */
function hasUnescapedWildcard(token: string): boolean {
  for (let i = 0; i < token.length; i++) {
    if (token[i] === '*' && !isEscaped(token, i)) return true
  }
  return false
}

/** densable 2.1.246 ns / os — shell metachar or fd redirect token. */
const BASH_RULE_SHELL_META_RE = /^(?:[|&;<>]|\d+[<>])/

/**
 * densable 2.1.323 #1973 (`$h`) — allow-rule leading env var assignment whose
 * value contains an unescaped `*` (e.g. `Bash(PORT=* npm run dev)`). Because
 * `*` also matches spaces, the rule can approve a different command that merely
 * mentions the trailing command token later on the line.
 */
function wildcardInEnvVarValue(content: string): string | undefined {
  if (content.endsWith(':*')) return
  const tokens = content.trim().split(/\s+/).filter(Boolean)
  const cmdIndex = tokens.findIndex(tok => !/^[A-Za-z_]\w*\+?=/.test(tok))
  const cmd = tokens[cmdIndex] ?? ''
  return !BASH_RULE_SHELL_META_RE.test(cmd) &&
    tokens.slice(0, cmdIndex).some(hasUnescapedWildcard)
    ? /^[^*]+/.exec(cmd)?.[0]
    : undefined
}

/**
 * densable 2.1.246 ss — allow-rule token with a wildcard before the rest of
 * the command. Returns the argv0 when that pattern is present.
 */
function wildcardBeforeSubcommand(content: string): string | undefined {
  if (content.endsWith(':*')) return
  const tokens = content.trim().split(/\s+/).filter(Boolean)
  const argv0 = tokens[0]
  if (tokens.length < 3 || argv0 === undefined || hasUnescapedWildcard(argv0)) {
    return
  }
  let sawWildcard = false
  for (const token of tokens.slice(1)) {
    if (BASH_RULE_SHELL_META_RE.test(token)) return
    if (hasUnescapedWildcard(token)) {
      sawWildcard = true
      continue
    }
    if (token.startsWith('-')) continue
    return sawWildcard ? argv0 : undefined
  }
}

/**
 * Tool names where a "whole-tool" allow rule (no parentheses, no ruleContent)
 * is forbidden. These tools serve user secrets to the model and require
 * per-key explicit allow. Whole-tool deny is fine (acts as kill switch).
 *
 * L4 note: 'LocalVaultFetch' is registered preemptively for a not-yet-built
 * future tool. If that tool ships under a different name, this entry becomes
 * dead and should be cleaned up.
 */
const VAULT_WHOLE_TOOL_ALLOW_FORBIDDEN = new Set<string>([
  'LocalVaultFetch', // future tool (not yet implemented; safe to remove if renamed)
])

/**
 * Validates permission rule format and content.
 *
 * @param rule  The rule string (e.g. "Bash(npm install)" or "VaultHttpFetch(github-token)")
 * @param behavior  Optional context: 'allow' | 'deny' | 'ask'. When provided,
 *   enables behavior-specific checks (e.g. reject `permissions.allow:[VaultHttpFetch]`
 *   whole-tool allow on vault tools while still permitting the same form under
 *   `permissions.deny` as a kill switch).
 *
 *   Backward compatible: existing callers that don't pass behavior get the
 *   syntactic-only validation they had before. The PermissionRuleSchema zod
 *   superRefine path (line ~244) deliberately omits behavior since the array
 *   it validates is shape-uniform; the behavior-aware filtering happens
 *   earlier in filterInvalidPermissionRules where the array key is known.
 */
export function validatePermissionRule(
  rule: string,
  behavior?: 'allow' | 'deny' | 'ask',
): {
  valid: boolean
  error?: string
  suggestion?: string
  examples?: string[]
  warning?: string
  securityNotice?: string
} {
  // Empty rule check
  if (!rule || rule.trim() === '') {
    return { valid: false, error: 'Permission rule cannot be empty' }
  }

  // Check parentheses matching first (only count unescaped parens)
  const openCount = countUnescapedChar(rule, '(')
  const closeCount = countUnescapedChar(rule, ')')
  if (openCount !== closeCount) {
    return {
      valid: false,
      error: 'Mismatched parentheses',
      suggestion:
        'Ensure all opening parentheses have matching closing parentheses',
    }
  }

  // Check for empty parentheses (escape-aware)
  if (hasUnescapedEmptyParens(rule)) {
    const toolName = rule.substring(0, rule.indexOf('('))
    if (!toolName) {
      return {
        valid: false,
        error: 'Empty parentheses with no tool name',
        suggestion: 'Specify a tool name before the parentheses',
      }
    }
    return {
      valid: false,
      error: 'Empty parentheses',
      suggestion: `Either specify a pattern or use just "${toolName}" without parentheses`,
      examples: [`${toolName}`, `${toolName}(some-pattern)`],
    }
  }

  // Parse the rule
  const parsed = permissionRuleValueFromString(rule)

  // MCP validation - must be done before general tool validation
  const mcpInfo = mcpInfoFromString(parsed.toolName)
  if (mcpInfo) {
    // MCP rules support server-level, tool-level, wildcard permissions, and
    // (2.1.352) single-parameter deny/ask rules like
    // `mcp__github__create_pull_request(repo:acme*)`.
    if (parsed.ruleContent !== undefined || countUnescapedChar(rule, '(') > 0) {
      if (behavior === 'allow') {
        return {
          valid: false,
          error:
            'MCP parameter rules in parentheses are only supported for deny and ask rules',
          suggestion: `Use "${parsed.toolName}" without parentheses, or move this rule to permissions.deny or permissions.ask`,
          examples: [
            `mcp__${mcpInfo.serverName}`,
            `mcp__${mcpInfo.serverName}__*`,
            mcpInfo.toolName && mcpInfo.toolName !== '*'
              ? `mcp__${mcpInfo.serverName}__${mcpInfo.toolName}`
              : undefined,
          ].filter(Boolean) as string[],
        }
      }
      if (parsed.ruleContent === undefined) {
        return {
          valid: false,
          error:
            'MCP rules do not support wildcard-only patterns in parentheses',
          suggestion: `Use "${parsed.toolName}" without parentheses, or specify a parameter pattern like "${parsed.toolName}(param:value*)"`,
          examples: [
            `mcp__${mcpInfo.serverName}`,
            `mcp__${mcpInfo.serverName}__*`,
            `${parsed.toolName}(repo:acme*)`,
          ],
        }
      }
      const paramRule = parseMcpParamRuleContent(parsed.ruleContent)
      if (!paramRule) {
        return {
          valid: false,
          error:
            'MCP parameter rules must use "param:value" format inside parentheses',
          suggestion: `Specify a parameter name before ":", such as "${parsed.toolName}(repo:acme*)"`,
          examples: [
            `${parsed.toolName}(repo:acme*)`,
            `mcp__${mcpInfo.serverName}__*`,
          ],
        }
      }
      // Official 2.1.354 (#73): warn when an MCP deny/ask rule contains a
      // Windows drive path like `C:/...` without a parameter name, since the
      // parser interprets the drive letter as a parameter name.
      if (isWindowsDrivePathWithoutParamName(parsed.ruleContent)) {
        const driveLetter = parsed.ruleContent[0]!
        return {
          valid: true,
          warning: `Rule "${rule}" parses "${driveLetter}" as a parameter name, not a drive. For a Windows path, put the parameter name first, as in (path:${parsed.ruleContent}).`,
        }
      }
      return { valid: true }
    }

    return { valid: true } // Valid MCP rule
  }

  // Tool name validation (for non-MCP tools)
  if (!parsed.toolName || parsed.toolName.length === 0) {
    return { valid: false, error: 'Tool name cannot be empty' }
  }

  // Check tool name starts with uppercase (standard tools)
  if (parsed.toolName[0] !== parsed.toolName[0]?.toUpperCase()) {
    return {
      valid: false,
      error: 'Tool names must start with uppercase',
      suggestion: `Use "${capitalize(String(parsed.toolName))}"`,
    }
  }

  // Check for custom validation rules first
  const customValidation = getCustomValidation(parsed.toolName)
  if (customValidation && parsed.ruleContent !== undefined) {
    const customResult = customValidation(parsed.ruleContent)
    if (!customResult.valid) {
      return customResult
    }
  }

  // Bash-specific validation
  if (isBashPrefixTool(parsed.toolName) && parsed.ruleContent !== undefined) {
    const content = parsed.ruleContent

    // Check for common :* mistakes - :* must be at the end (legacy prefix syntax)
    if (content.includes(':*') && !content.endsWith(':*')) {
      return {
        valid: false,
        error: 'The :* pattern must be at the end',
        suggestion:
          'Move :* to the end for prefix matching, or use * for wildcard matching',
        examples: [
          'Bash(npm run:*) - prefix matching (legacy)',
          'Bash(npm run *) - wildcard matching',
        ],
      }
    }

    // Check for :* without a prefix
    if (content === ':*') {
      return {
        valid: false,
        error: 'Prefix cannot be empty before :*',
        suggestion: 'Specify a command prefix before :*',
        examples: ['Bash(npm:*)', 'Bash(git:*)'],
      }
    }

    // Note: We don't validate quote balancing because bash quoting rules are complex.
    // A command like `grep '"'` has valid unbalanced double quotes.
    // Users who create patterns with unintended quote mismatches will discover
    // the issue when matching doesn't work as expected.

    // Wildcards are now allowed at any position for flexible pattern matching
    // Examples of valid wildcard patterns:
    // - "npm *" matches "npm install", "npm run test", etc.
    // - "* install" matches "npm install", "yarn install", etc.
    // - "git * main" matches "git checkout main", "git push main", etc.
    // - "npm * --save" matches "npm install foo --save", etc.
    //
    // Legacy :* syntax continues to work for backwards compatibility:
    // - "npm:*" matches "npm" or "npm <anything>" (prefix matching with word boundary)

    // densable 2.1.323 #1973 & 2.1.246 #1 — allow-only startup warnings (valid:true + warning).
    if (behavior === 'allow') {
      const envWildcardCmd = wildcardInEnvVarValue(content)
      if (envWildcardCmd !== undefined) {
        return {
          valid: true,
          warning: `${permissionRuleValueToString(parsed)} has a * in a variable's value. A * also matches spaces, so this rule can also approve a different command that has ${envWildcardCmd} later in the line, without a prompt. Give the variable an exact value instead.`,
          securityNotice: `${permissionRuleValueToString(parsed)} allows any command at the * in its value · use an exact value`,
        }
      }
      const argv0 = wildcardBeforeSubcommand(content)
      if (argv0 !== undefined) {
        const isGit = argv0 === 'git'
        const gitExtra = isGit
          ? ' For git, options such as -c and --exec-path can run arbitrary commands.'
          : ''
        const gitExample = isGit ? ' (for example Bash(git status *))' : ''
        return {
          valid: true,
          warning: `${permissionRuleValueToString(parsed)} has a wildcard before the rest of the command, so it also matches any options inserted at that position and approves them without a prompt.${gitExtra} Replace that * with the exact value you mean, or only use * after the subcommand${gitExample}.`,
          securityNotice: `${permissionRuleValueToString(parsed)} allows any option at its * · use an exact value`,
        }
      }
    }
  }

  // File tool validation
  if (isFilePatternTool(parsed.toolName) && parsed.ruleContent !== undefined) {
    const content = parsed.ruleContent

    // Check for :* in file patterns (common mistake from Bash patterns)
    if (content.includes(':*')) {
      return {
        valid: false,
        error: 'The ":*" syntax is only for Bash prefix rules',
        suggestion: 'Use glob patterns like "*" or "**" for file matching',
        examples: [
          `${parsed.toolName}(*.ts) - matches .ts files`,
          `${parsed.toolName}(src/**) - matches all files in src`,
          `${parsed.toolName}(**/*.test.ts) - matches test files`,
        ],
      }
    }

    // Warn about wildcards not at boundaries
    if (
      content.includes('*') &&
      !content.match(/^\*|\*$|\*\*|\/\*|\*\.|\*\)/) &&
      !content.includes('**')
    ) {
      // This is a loose check - wildcards in the middle might be valid in some cases
      // but often indicate confusion
      return {
        valid: false,
        error: 'Wildcard placement might be incorrect',
        suggestion: 'Wildcards are typically used at path boundaries',
        examples: [
          `${parsed.toolName}(*.js) - all .js files`,
          `${parsed.toolName}(src/*) - all files directly in src`,
          `${parsed.toolName}(src/**) - all files recursively in src`,
        ],
      }
    }
  }

  // Behavior-aware checks for vault-class tools.
  // Re-uses the `parsed` result from line 125 (no second parse call).
  if (behavior === 'allow' && parsed) {
    // Forbid whole-tool allow (no parentheses, no ruleContent).
    if (
      parsed.ruleContent === undefined &&
      VAULT_WHOLE_TOOL_ALLOW_FORBIDDEN.has(parsed.toolName)
    ) {
      return {
        valid: false,
        error: `Whole-tool allow forbidden for vault tool '${parsed.toolName}'`,
        suggestion: `Use per-key + per-host allow: '${parsed.toolName}(your-key-name@host)'`,
        examples: [
          `${parsed.toolName}(github-token@api.github.com)`,
          `${parsed.toolName}(my-api@*) - allow any host (advanced)`,
        ],
      }
    }
  }

  return { valid: true }
}

/**
 * Custom Zod schema for permission rule arrays
 */
export const PermissionRuleSchema = lazySchema(() =>
  z.string().superRefine((val, ctx) => {
    const result = validatePermissionRule(val)
    if (!result.valid) {
      let message = result.error!
      if (result.suggestion) {
        message += `. ${result.suggestion}`
      }
      if (result.examples && result.examples.length > 0) {
        message += `. Examples: ${result.examples.join(', ')}`
      }
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message,
        params: { received: val },
      })
    }
  }),
)

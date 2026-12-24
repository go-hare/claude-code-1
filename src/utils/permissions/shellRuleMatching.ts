/**
 * Shared permission rule matching utilities for shell tools.
 *
 * Extracts common logic for:
 * - Parsing permission rules (exact, prefix, wildcard)
 * - Matching commands against rules
 * - Generating permission suggestions
 */

import type { PermissionUpdate } from './PermissionUpdateSchema.js'

// Null-byte sentinel placeholders for wildcard pattern escaping — module-level
// so the RegExp objects are compiled once instead of per permission check.
const ESCAPED_STAR_PLACEHOLDER = '\x00ESCAPED_STAR\x00'
const ESCAPED_BACKSLASH_PLACEHOLDER = '\x00ESCAPED_BACKSLASH\x00'
const ESCAPED_PLACEHOLDER_RE = new RegExp(
  `${ESCAPED_STAR_PLACEHOLDER}|${ESCAPED_BACKSLASH_PLACEHOLDER}`,
  'g',
)
const DOUBLE_STAR_SLASH_RE = /\/(?:\*\*\/)+/g

// Official 2.1.353 (#240): Cache compiled wildcard matchers and parsed rules
// across tool checks so turns with many permission rules do not re-escape,
// re-split, and recompile RegExp objects on every evaluation.
const MAX_RULE_MATCHER_CACHE_SIZE = 4096

type CompiledWildcardSegment = {
  readonly re: RegExp
  readonly overlap: number
}

type CompiledWildcardPattern = {
  readonly prefix: string
  readonly segments: readonly CompiledWildcardSegment[]
}

const wildcardPatternCache = new Map<string, CompiledWildcardPattern>()
const parsedPermissionRuleCache = new Map<string, ShellPermissionRule>()

export function getShellRuleMatcherCacheStatsForTesting(): {
  wildcardCacheSize: number
  parsedRuleCacheSize: number
} {
  return {
    wildcardCacheSize: wildcardPatternCache.size,
    parsedRuleCacheSize: parsedPermissionRuleCache.size,
  }
}

export function clearShellRuleMatcherCacheForTesting(): void {
  wildcardPatternCache.clear()
  parsedPermissionRuleCache.clear()
}

function getCompiledWildcardPattern(
  normalizedPattern: string,
  caseInsensitive: boolean,
): CompiledWildcardPattern {
  const cacheKey = `${caseInsensitive ? '1' : '0'}:${normalizedPattern}`
  const cached = wildcardPatternCache.get(cacheKey)
  if (cached !== undefined) {
    return cached
  }

  const prefix = caseInsensitive ? '' : extractWildcardPrefix(normalizedPattern)

  // Process the pattern to handle escape sequences: \* and \\
  let processed = ''
  let i = 0
  while (i < normalizedPattern.length) {
    const char = normalizedPattern[i]
    if (char === '\\' && i + 1 < normalizedPattern.length) {
      const nextChar = normalizedPattern[i + 1]
      if (nextChar === '*') {
        processed += ESCAPED_STAR_PLACEHOLDER
        i += 2
        continue
      } else if (nextChar === '\\') {
        processed += ESCAPED_BACKSLASH_PLACEHOLDER
        i += 2
        continue
      }
    }
    processed += char
    i++
  }

  const rawSegments = processed
    .replace(/[.+?^${}()|[\]\\'"]/g, '\\$&')
    .split(DOUBLE_STAR_SLASH_RE)
    .flatMap((part, partIndex, parts) =>
      `${partIndex > 0 ? '/' : ''}${part}${partIndex < parts.length - 1 ? '/' : ''}`
        .split('*')
        .map((sub, subIndex) => ({
          source: sub.replace(ESCAPED_PLACEHOLDER_RE, match =>
            match === ESCAPED_STAR_PLACEHOLDER ? '\\*' : '\\\\',
          ),
          overlap: partIndex > 0 && subIndex === 0 ? 1 : 0,
        })),
    )

  const [first, second] = rawSegments
  if (rawSegments.length === 2 && first && second?.source === '') {
    first.source = first.source.replace(/ $/, '(?: |$$)')
  }

  const segments: CompiledWildcardSegment[] = rawSegments.map(
    ({ source, overlap }, segIndex) => ({
      re: new RegExp(
        source + (segIndex === rawSegments.length - 1 ? '$' : ''),
        (segIndex === 0 ? 'y' : 'g') + (caseInsensitive ? 'i' : ''),
      ),
      overlap,
    }),
  )

  const compiled: CompiledWildcardPattern = { prefix, segments }
  if (wildcardPatternCache.size >= MAX_RULE_MATCHER_CACHE_SIZE) {
    const oldest = wildcardPatternCache.keys().next().value
    if (oldest !== undefined) wildcardPatternCache.delete(oldest)
  }
  wildcardPatternCache.set(cacheKey, compiled)
  return compiled
}

function collapseHorizontalWhitespace(text: string): string {
  return text.replace(/[ \t]{2,}|\t/g, ' ')
}

function extractWildcardPrefix(pattern: string): string {
  return pattern
    .trim()
    .replace(/[*\\].*/s, '')
    .trimEnd()
}

/**
 * Parsed permission rule discriminated union.
 */
export type ShellPermissionRule =
  | {
      type: 'exact'
      command: string
    }
  | {
      type: 'prefix'
      prefix: string
    }
  | {
      type: 'wildcard'
      pattern: string
    }

/**
 * Extract prefix from legacy :* syntax (e.g., "npm:*" -> "npm")
 * This is maintained for backwards compatibility.
 */
export function permissionRuleExtractPrefix(
  permissionRule: string,
): string | null {
  const match = permissionRule.match(/^(.+):\*$/)
  return match?.[1] ?? null
}

/**
 * Check if a pattern contains unescaped wildcards (not legacy :* syntax).
 * Returns true if the pattern contains * that are not escaped with \ or part of :* at the end.
 */
export function hasWildcards(pattern: string): boolean {
  // If it ends with :*, it's legacy prefix syntax, not wildcard
  if (pattern.endsWith(':*')) {
    return false
  }
  // Check for unescaped * anywhere in the pattern
  // An asterisk is unescaped if it's not preceded by a backslash,
  // or if it's preceded by an even number of backslashes (escaped backslashes)
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '*') {
      // Count backslashes before this asterisk
      let backslashCount = 0
      let j = i - 1
      while (j >= 0 && pattern[j] === '\\') {
        backslashCount++
        j--
      }
      // If even number of backslashes (including 0), the asterisk is unescaped
      if (backslashCount % 2 === 0) {
        return true
      }
    }
  }
  return false
}

/**
 * Match a command against a wildcard pattern.
 * Wildcards (*) match any sequence of characters.
 * Use \* to match a literal asterisk character.
 * Use \\ to match a literal backslash.
 *
 * @param pattern - The permission rule pattern with wildcards
 * @param command - The command to match against
 * @returns true if the command matches the pattern
 */
export function matchWildcardPattern(
  pattern: string,
  command: string,
  caseInsensitive = false,
  collapseSpaces = false,
): boolean {
  if (pattern.includes('\x00')) {
    return false
  }
  // Trim leading/trailing whitespace from pattern
  const trimmedPattern = pattern.trim()
  const normalizedPattern = collapseSpaces
    ? collapseHorizontalWhitespace(trimmedPattern)
    : trimmedPattern
  const normalizedCommand = collapseSpaces
    ? collapseHorizontalWhitespace(command)
    : command

  const compiled = getCompiledWildcardPattern(
    normalizedPattern,
    caseInsensitive,
  )
  if (!caseInsensitive && !normalizedCommand.startsWith(compiled.prefix)) {
    return false
  }

  let pos = 0
  for (const { re, overlap } of compiled.segments) {
    re.lastIndex = pos - overlap
    if (!re.test(normalizedCommand)) {
      return false
    }
    pos = re.lastIndex
  }
  return true
}

/**
 * Parse a permission rule string into a structured rule object (memoized).
 */
export function parsePermissionRule(
  permissionRule: string,
): ShellPermissionRule {
  const cached = parsedPermissionRuleCache.get(permissionRule)
  if (cached !== undefined) {
    return cached
  }

  let parsed: ShellPermissionRule
  // Check for legacy :* prefix syntax first (backwards compatibility)
  const prefix = permissionRuleExtractPrefix(permissionRule)
  if (prefix !== null) {
    parsed = Object.freeze({
      type: 'prefix' as const,
      prefix,
    })
  } else if (hasWildcards(permissionRule)) {
    // Check for new wildcard syntax (contains * but not :* at end)
    parsed = Object.freeze({
      type: 'wildcard' as const,
      pattern: permissionRule,
    })
  } else {
    // Otherwise, it's an exact match
    parsed = Object.freeze({
      type: 'exact' as const,
      command: permissionRule,
    })
  }

  if (parsedPermissionRuleCache.size >= MAX_RULE_MATCHER_CACHE_SIZE) {
    const oldest = parsedPermissionRuleCache.keys().next().value
    if (oldest !== undefined) parsedPermissionRuleCache.delete(oldest)
  }
  parsedPermissionRuleCache.set(permissionRule, parsed)
  return parsed
}

const XARGS_FLAGS_TAKING_ARG = new Set([
  '-a',
  '-d',
  '-E',
  '-I',
  '-J',
  '-L',
  '-n',
  '-P',
  '-R',
  '-S',
  '-s',
  '--arg-file',
  '--delimiter',
  '--eof',
  '--replace',
  '--max-lines',
  '--max-args',
  '--max-procs',
  '--max-chars',
])

/**
 * Official 2.1.348 (#491): Given a shell command (possibly a pipeline such as
 * `find . -name '*.ts' | xargs -0 sed -i 's/a/b/'`), extract any `xargs`
 * target command (`sed -i 's/a/b/'`) and its program name (`sed`).
 */
export function extractXargsTargetCommands(
  command: string,
): Array<{ program: string; targetCommand: string }> {
  const out: Array<{ program: string; targetCommand: string }> = []
  // Split on top-level pipeline / list separators (best-effort for hint text)
  const segments = command.split(/\s*(?:\|\||&&|[|;\n])\s*/)
  for (const rawSeg of segments) {
    const seg = rawSeg.trim()
    if (!seg) continue
    // Match leading `xargs` (optionally after env/command prefix)
    const tokens = seg.match(/(?:'[^']*'|"[^"]*"|\S)+/g)
    if (!tokens || tokens.length < 2) continue
    let idx = 0
    while (
      idx < tokens.length &&
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)
    ) {
      idx++
    }
    if (tokens[idx] !== 'xargs') continue
    idx++
    while (idx < tokens.length) {
      const tok = tokens[idx]!
      if (tok === '--') {
        idx++
        break
      }
      if (!tok.startsWith('-')) {
        break
      }
      if (tok.includes('=')) {
        idx++
        continue
      }
      if (XARGS_FLAGS_TAKING_ARG.has(tok)) {
        idx += 2
        continue
      }
      // Combined short flag with attached value like `-n1` or `-I{}` or boolean `-0r`
      idx++
    }
    if (idx >= tokens.length) continue
    const targetTokens = tokens.slice(idx)
    const program = targetTokens[0]!.replace(/^['"]|['"]$/g, '')
    if (!program || program.startsWith('-')) continue
    out.push({
      program,
      targetCommand: targetTokens.join(' '),
    })
  }
  return out
}

function allowRuleMatchesDirectCommand(
  ruleContent: string,
  targetCommand: string,
): boolean {
  const parsed = parsePermissionRule(ruleContent)
  switch (parsed.type) {
    case 'exact':
      return targetCommand.trim() === parsed.command.trim()
    case 'prefix': {
      const normCmd = targetCommand.trim()
      const normPrefix = parsed.prefix.trim()
      return normCmd === normPrefix || normCmd.startsWith(`${normPrefix} `)
    }
    case 'wildcard':
      return matchWildcardPattern(parsed.pattern, targetCommand.trim())
  }
}

/**
 * Official 2.1.348 (#491): In `claude -p` and `dontAsk` mode, when a command
 * is denied because it runs a program through `xargs` even though an allow
 * rule covers running that program directly, return a clear hint so Claude
 * runs the program directly instead of giving up.
 */
export function findXargsDirectAllowHint(
  command: string,
  allowRuleContents: Iterable<string>,
): string | null {
  const targets = extractXargsTargetCommands(command)
  if (targets.length === 0) return null
  const rules = Array.from(allowRuleContents)
  if (rules.length === 0) return null
  const allowedPrograms = new Set<string>()
  for (const { program, targetCommand } of targets) {
    if (
      rules.some(rule => allowRuleMatchesDirectCommand(rule, targetCommand))
    ) {
      allowedPrograms.add(program)
    }
  }
  if (allowedPrograms.size === 0) return null
  const list = Array.from(allowedPrograms)
    .map(p => `\`${p}\``)
    .join(', ')
  const plural = allowedPrograms.size > 1
  return `Note: A permission rule allows running ${list} directly, but not through \`xargs\`. Run ${plural ? 'those programs' : list} directly (for example with explicit arguments or a direct invocation) instead of piping through \`xargs\`.`
}

/**
 * Generate permission update suggestion for an exact command match.
 */
export function suggestionForExactCommand(
  toolName: string,
  command: string,
): PermissionUpdate[] {
  return [
    {
      type: 'addRules',
      rules: [
        {
          toolName,
          ruleContent: command,
        },
      ],
      behavior: 'allow',
      destination: 'localSettings',
    },
  ]
}

/**
 * Generate permission update suggestion for a prefix match.
 */
export function suggestionForPrefix(
  toolName: string,
  prefix: string,
): PermissionUpdate[] {
  return [
    {
      type: 'addRules',
      rules: [
        {
          toolName,
          ruleContent: `${prefix}:*`,
        },
      ],
      behavior: 'allow',
      destination: 'localSettings',
    },
  ]
}

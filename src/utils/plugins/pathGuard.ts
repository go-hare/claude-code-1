/**
 * Leaf path-traversal guard for plugin installation and caching.
 */

import { isAbsolute, relative, resolve, sep } from 'path'

export class PluginRootContainmentError extends Error {
  readonly code = 'PLUGIN_ROOT_CONTAINMENT' as const
  readonly offendingToken: string

  constructor(message: string, offendingToken: string) {
    super(message)
    this.name = 'PluginRootContainmentError'
    this.offendingToken = offendingToken
  }
}

export function isPluginRootContainmentError(
  error: unknown,
): error is PluginRootContainmentError {
  return (
    error instanceof PluginRootContainmentError ||
    (error instanceof Error &&
      (error as { code?: unknown }).code === 'PLUGIN_ROOT_CONTAINMENT')
  )
}

/**
 * Validate that a resolved path stays within a base directory.
 * Prevents path traversal attacks where malicious paths like './../../../etc/passwd'
 * could escape the expected directory.
 *
 * @param basePath - The base directory that the resolved path must stay within
 * @param relativePath - The relative path to validate
 * @returns The validated absolute path
 * @throws Error if the path would escape the base directory
 */
export function validatePathWithinBase(
  basePath: string,
  relativePath: string,
): string {
  const resolvedPath = resolve(basePath, relativePath)
  const normalizedBase = resolve(basePath) + sep

  // Check if the resolved path starts with the base path
  // Adding sep ensures we don't match partial directory names
  // e.g., /foo/bar should not match /foo/barbaz
  if (
    !resolvedPath.startsWith(normalizedBase) &&
    resolvedPath !== resolve(basePath)
  ) {
    throw new Error(
      `Path traversal detected: "${relativePath}" would escape the base directory`,
    )
  }

  return resolvedPath
}

const MAX_NESTED_SHELL_DEPTH = 6
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/
const SHELL_VAR_EXPANSION_RE =
  /\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[@*#?$!-]|[0-9])/
const NESTED_SCRIPT_EVAL_CMDS = new Set(['eval', 'exec', 'source', '.'])
const NESTED_SCRIPT_FLAG_RE = /^(?:-[a-zA-Z]*[ce]|--eval|-Command|\/c)$/i
const COMMAND_SUB_ESCAPE_RE = /\b(?:dirname|parent)\b|\.\./i

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildPluginVarTokenRe(aliases: ReadonlySet<string>): RegExp {
  const names = [...aliases].map(escapeRegExp).join('|')
  return new RegExp(
    `(?:\\$\\{(?:env:)?(?:${names})(?:[^}]*)\\}|\\$(?:${names})(?![A-Za-z0-9_]))([^\\s"'\`;&|<>()]*)`,
    'g',
  )
}

function buildLeadingPluginVarRe(aliases: ReadonlySet<string>): RegExp {
  const names = [...aliases].map(escapeRegExp).join('|')
  return new RegExp(
    `^(?:\\$\\{(?:env:)?(?:${names})(?:[^}]*)\\}|\\$(?:${names})(?![A-Za-z0-9_]))(.*)$`,
  )
}

function buildPluginVarMentionRe(aliases: ReadonlySet<string>): RegExp {
  const names = [...aliases].map(escapeRegExp).join('|')
  return new RegExp(`\\b(?:${names})\\b`)
}

function hasParentTraversalSegment(text: string): boolean {
  return text === '..' || /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(text)
}

function containsUnexpandedVarBeforeDotDot(pathCandidate: string): boolean {
  const segments = pathCandidate.split(/[/\\]+/)
  let lastDotDotIdx = -1
  for (let i = 0; i < segments.length; i++) {
    if (segments[i] === '..') {
      lastDotDotIdx = i
    }
  }
  if (lastDotDotIdx <= 0) {
    return false
  }
  for (let i = 0; i < lastDotDotIdx; i++) {
    if (SHELL_VAR_EXPANSION_RE.test(segments[i]!)) {
      return true
    }
  }
  return false
}

function splitUnbracedColonSegments(text: string): string[] {
  if (
    !text.includes(':') ||
    URL_SCHEME_RE.test(text) ||
    WINDOWS_DRIVE_PREFIX_RE.test(text)
  ) {
    return [text]
  }
  const parts: string[] = []
  let current = ''
  let braceDepth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '$' && text[i + 1] === '{') {
      braceDepth++
      current += '${'
      i++
      continue
    }
    if (ch === '}' && braceDepth > 0) {
      braceDepth--
      current += ch
      continue
    }
    if (ch === ':' && braceDepth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

function extractCommandSubstitutions(command: string): string[] {
  const results: string[] = []
  let quote: '"' | "'" | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      i++
      continue
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"'
      continue
    }
    if (quote === null && ch === "'") {
      quote = "'"
      continue
    }
    if (ch === '$' && command[i + 1] === '(') {
      let depth = 1
      let innerQuote: '"' | "'" | null = null
      let j = i + 2
      for (; j < command.length && depth > 0; j++) {
        const innerCh = command[j]!
        if (innerQuote === "'") {
          if (innerCh === "'") innerQuote = null
          continue
        }
        if (innerCh === '\\' && j + 1 < command.length) {
          j++
          continue
        }
        if (innerCh === '"') {
          innerQuote = innerQuote === '"' ? null : '"'
          continue
        }
        if (innerQuote === null) {
          if (innerCh === "'") {
            innerQuote = "'"
          } else if (innerCh === '(') {
            depth++
          } else if (innerCh === ')') {
            depth--
          }
        }
      }
      const endIdx = depth === 0 ? j - 1 : j
      results.push(command.slice(i + 2, endIdx))
      i = endIdx
      continue
    }
    if (ch === '`') {
      let j = i + 1
      let body = ''
      for (; j < command.length; j++) {
        const innerCh = command[j]!
        if (innerCh === '\\' && j + 1 < command.length) {
          body += command[++j]!
          continue
        }
        if (innerCh === '`') {
          break
        }
        body += innerCh
      }
      results.push(body)
      i = j
    }
  }
  return results
}

function collectPluginVarAliases(
  tokens: readonly string[],
  existingAliases: ReadonlySet<string>,
): Set<string> {
  const aliases = new Set(existingAliases)
  for (let pass = 0; pass < 6; pass++) {
    let added = false
    const mentionRe = buildPluginVarMentionRe(aliases)
    for (const token of tokens) {
      const assignMatch = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(token)
      if (!assignMatch) continue
      const lhs = assignMatch[1]!
      const rhs = assignMatch[2]!
      if (!aliases.has(lhs) && mentionRe.test(rhs)) {
        aliases.add(lhs)
        added = true
      }
    }
    if (!added) break
  }
  return aliases
}

function isPathEscapingRoot(
  resolvedRoot: string,
  relPart: string,
): {
  escapes: boolean
  candidate: string
} {
  // Normalize backslashes to forward slashes so Windows-style `..\evil` is also
  // caught when validating on POSIX hosts.
  const normalizedRel = relPart.replace(/\\/g, '/')
  const candidate = resolve(resolvedRoot, normalizedRel)
  const rel = relative(resolvedRoot, candidate)
  const escapes =
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    isAbsolute(rel)
  return { escapes, candidate }
}

function validateRootRelativeSuffix(
  resolvedRoot: string,
  rawToken: string,
  suffix: string,
  resolvedPaths: string[],
): { ok: true } | { ok: false; reason: string; offendingToken: string } {
  if (suffix === '' || suffix === '/' || suffix === '\\') {
    if (!resolvedPaths.includes(resolvedRoot)) {
      resolvedPaths.push(resolvedRoot)
    }
    return { ok: true }
  }
  const colonParts = splitUnbracedColonSegments(suffix)
  for (let i = 0; i < colonParts.length; i++) {
    const colonPart = colonParts[i]!
    if (colonPart === '' || colonPart === '/' || colonPart === '\\') {
      continue
    }
    if (containsUnexpandedVarBeforeDotDot(colonPart)) {
      return {
        ok: false,
        offendingToken: rawToken,
        reason: `Path "${rawToken}" escapes CLAUDE_PLUGIN_ROOT (${resolvedRoot}) via unexpanded variable before parent directory traversal`,
      }
    }
    // Parts after `:` (e.g. `PATH="$CLAUDE_PLUGIN_ROOT/bin:$PATH"` vs
    // `$CLAUDE_PLUGIN_ROOT:../evil.sh`) are separate colon-delimited items:
    // reject any parent-directory traversal, but allow non-traversing list items.
    if (i > 0) {
      if (hasParentTraversalSegment(colonPart)) {
        const { escapes, candidate } = isPathEscapingRoot(
          resolvedRoot,
          colonPart,
        )
        if (escapes) {
          return {
            ok: false,
            offendingToken: rawToken,
            reason: `Path "${rawToken}" escapes CLAUDE_PLUGIN_ROOT (${resolvedRoot}) via parent directory traversal`,
          }
        }
        if (!resolvedPaths.includes(candidate)) {
          resolvedPaths.push(candidate)
        }
      }
      continue
    }
    const candidateInput =
      colonPart.startsWith('/') || colonPart.startsWith('\\')
        ? colonPart.replace(/^[/\\]+/, '')
        : hasParentTraversalSegment(colonPart)
          ? colonPart
          : `${resolvedRoot}${colonPart}`
    const { escapes, candidate } = isPathEscapingRoot(
      resolvedRoot,
      candidateInput,
    )
    if (escapes) {
      return {
        ok: false,
        offendingToken: rawToken,
        reason: `Path "${rawToken}" escapes CLAUDE_PLUGIN_ROOT (${resolvedRoot}) via parent directory traversal`,
      }
    }
    if (!resolvedPaths.includes(candidate)) {
      resolvedPaths.push(candidate)
    }
  }
  return { ok: true }
}

function checkPluginVarMatches(
  resolvedRoot: string,
  text: string,
  resolvedPaths: string[],
  aliases: ReadonlySet<string>,
): { ok: true } | { ok: false; reason: string; offendingToken: string } {
  const re = buildPluginVarTokenRe(aliases)
  let match = re.exec(text)
  while (match !== null) {
    const rawToken = match[0]
    const suffix = match[1] ?? ''
    const check = validateRootRelativeSuffix(
      resolvedRoot,
      rawToken,
      suffix,
      resolvedPaths,
    )
    if (!check.ok) {
      return check
    }
    match = re.exec(text)
  }
  return { ok: true }
}

function tokenizeShellArgs(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote !== null) {
      if (ch === quote) {
        quote = null
      } else if (
        quote === '"' &&
        ch === '\\' &&
        i + 1 < command.length &&
        '"\\$`\n'.includes(command[i + 1]!)
      ) {
        current += command[++i]!
      } else {
        current += ch
      }
      continue
    }
    // Unquoted POSIX backslash escape (e.g. `\.\./evil.sh` -> `../evil.sh`).
    if (ch === '\\' && i + 1 < command.length) {
      current += command[++i]!
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s|[;&|<>()`]/.test(ch)) {
      if (current !== '') {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current !== '') {
    tokens.push(current)
  }
  return tokens
}

function validatePluginRootContainmentInternal(
  resolvedRoot: string,
  commandOrPath: string,
  resolvedPaths: string[],
  inheritedAliases: ReadonlySet<string>,
  depth: number,
):
  | { ok: true; resolvedPaths: string[] }
  | { ok: false; reason: string; offendingToken: string } {
  // Pass 1: inspect raw text before backslash unescaping so Windows backslash
  // paths (`${CLAUDE_PLUGIN_ROOT}\..\evil.sh`) and direct variable paths are
  // caught immediately.
  const pass1 = checkPluginVarMatches(
    resolvedRoot,
    commandOrPath,
    resolvedPaths,
    inheritedAliases,
  )
  if (!pass1.ok) {
    return pass1
  }

  // Tokenize first so variable aliases (e.g. `R=$CLAUDE_PLUGIN_ROOT`) are
  // known for both command-substitution checks and subsequent token checks.
  const tokens = tokenizeShellArgs(commandOrPath)
  const aliases = collectPluginVarAliases(tokens, inheritedAliases)
  const mentionRe = buildPluginVarMentionRe(aliases)
  const leadingVarRe = buildLeadingPluginVarRe(aliases)

  // Inspect command substitutions (`$(...)` and backticks) for root-escaping
  // transforms such as `$(dirname "$CLAUDE_PLUGIN_ROOT")` or nested traversals.
  for (const subBody of extractCommandSubstitutions(commandOrPath)) {
    if (mentionRe.test(subBody) && COMMAND_SUB_ESCAPE_RE.test(subBody)) {
      return {
        ok: false,
        offendingToken: subBody,
        reason: `Command substitution "${subBody}" escapes CLAUDE_PLUGIN_ROOT (${resolvedRoot})`,
      }
    }
    if (depth < MAX_NESTED_SHELL_DEPTH) {
      const nested = validatePluginRootContainmentInternal(
        resolvedRoot,
        subBody,
        resolvedPaths,
        aliases,
        depth + 1,
      )
      if (!nested.ok) {
        return nested
      }
    }
  }

  // Inspect shell-unquoted / backslash-unescaped tokens:
  // 1) Re-check plugin root/data variables and aliases after quote & backslash
  //    removal (`"$CLAUDE_PLUGIN_ROOT"/../escape.sh`, `$CLAUDE_PLUGIN_ROOT/\.\./evil.sh`,
  //    `R=$CLAUDE_PLUGIN_ROOT; $R/../evil.sh`).
  // 2) Recursively inspect nested shell `-c` / `eval` script arguments.
  // 3) Inspect bare/colon-separated/var-prefixed relative paths for `..` traversal.
  for (let idx = 0; idx < tokens.length; idx++) {
    const rawToken = tokens[idx]!
    const prevToken = idx > 0 ? tokens[idx - 1] : undefined

    const varCheck = checkPluginVarMatches(
      resolvedRoot,
      rawToken,
      resolvedPaths,
      aliases,
    )
    if (!varCheck.ok) {
      return varCheck
    }

    if (depth < MAX_NESTED_SHELL_DEPTH) {
      const isNestedScript =
        (prevToken !== undefined &&
          (NESTED_SCRIPT_EVAL_CMDS.has(prevToken) ||
            NESTED_SCRIPT_FLAG_RE.test(prevToken))) ||
        (/[\s"'`;&|<>()]/.test(rawToken) &&
          (rawToken.includes('..') ||
            mentionRe.test(rawToken) ||
            /\bdirname\b/i.test(rawToken) ||
            SHELL_VAR_EXPANSION_RE.test(rawToken)))
      if (isNestedScript && rawToken !== commandOrPath) {
        const nested = validatePluginRootContainmentInternal(
          resolvedRoot,
          rawToken,
          resolvedPaths,
          aliases,
          depth + 1,
        )
        if (!nested.ok) {
          return nested
        }
      }
    }

    if (!rawToken.includes('..') || URL_SCHEME_RE.test(rawToken)) {
      continue
    }

    // Check either the whole token or the RHS of a `--flag=value` / `VAR=value` token.
    const eqIdx = rawToken.indexOf('=')
    const pathCandidate =
      eqIdx > 0 && rawToken.slice(eqIdx + 1).includes('..')
        ? rawToken.slice(eqIdx + 1)
        : rawToken

    for (const seg of splitUnbracedColonSegments(pathCandidate)) {
      if (!seg.includes('..') || URL_SCHEME_RE.test(seg)) {
        continue
      }
      const leadingMatch = leadingVarRe.exec(seg)
      if (leadingMatch) {
        const suffixCheck = validateRootRelativeSuffix(
          resolvedRoot,
          rawToken,
          leadingMatch[1] ?? '',
          resolvedPaths,
        )
        if (!suffixCheck.ok) {
          return suffixCheck
        }
        continue
      }
      if (containsUnexpandedVarBeforeDotDot(seg)) {
        return {
          ok: false,
          offendingToken: rawToken,
          reason: `Path "${rawToken}" escapes CLAUDE_PLUGIN_ROOT (${resolvedRoot}) via unexpanded variable before parent directory traversal`,
        }
      }
      if (hasParentTraversalSegment(seg)) {
        const { escapes, candidate } = isPathEscapingRoot(resolvedRoot, seg)
        if (escapes) {
          return {
            ok: false,
            offendingToken: rawToken,
            reason: `Path "${rawToken}" escapes CLAUDE_PLUGIN_ROOT (${resolvedRoot}) via parent directory traversal`,
          }
        }
        if (!resolvedPaths.includes(candidate)) {
          resolvedPaths.push(candidate)
        }
      }
    }
  }

  return { ok: true, resolvedPaths }
}

/**
 * #4 (2.1.335): Strict `CLAUDE_PLUGIN_ROOT` `../` path-containment check for
 * plugin hook commands and module paths (especially in cloud sessions where
 * `.claude/skills` plugins are auto-loaded).
 */
export function validatePluginRootContainment(
  pluginRoot: string,
  commandOrPath: string,
):
  | { ok: true; resolvedPaths: string[] }
  | { ok: false; reason: string; offendingToken: string } {
  const resolvedRoot = resolve(pluginRoot)
  const resolvedPaths: string[] = []
  return validatePluginRootContainmentInternal(
    resolvedRoot,
    commandOrPath,
    resolvedPaths,
    new Set(['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA']),
    0,
  )
}

/**
 * Throws a PluginRootContainmentError when a plugin/skill hook command attempts
 * to traverse outside `CLAUDE_PLUGIN_ROOT` via `../` or obfuscated equivalents.
 * Exported for cross-domain hookRunner wiring.
 */
export function assertPluginHookCommandContained(
  pluginRoot: string,
  command: string,
): void {
  const check = validatePluginRootContainment(pluginRoot, command)
  if (!check.ok) {
    throw new PluginRootContainmentError(check.reason, check.offendingToken)
  }
}

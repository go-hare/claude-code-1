/**
 * Leaf path-traversal guard for plugin installation and caching.
 */

import { isAbsolute, relative, resolve, sep } from 'path'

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

const PLUGIN_ROOT_VAR_TOKEN_RE =
  /(?:\$\{(?:env:)?CLAUDE_PLUGIN_(?:ROOT|DATA)\}|\$CLAUDE_PLUGIN_(?:ROOT|DATA)(?![A-Za-z0-9_]))([^\s"'`;&|<>():]*)/g

function checkPluginVarMatches(
  resolvedRoot: string,
  text: string,
  resolvedPaths: string[],
): { ok: true } | { ok: false; reason: string; offendingToken: string } {
  PLUGIN_ROOT_VAR_TOKEN_RE.lastIndex = 0
  let match = PLUGIN_ROOT_VAR_TOKEN_RE.exec(text)
  while (match !== null) {
    const rawToken = match[0]
    const suffix = match[1] ?? ''
    if (suffix === '' || suffix === '/' || suffix === '\\') {
      if (!resolvedPaths.includes(resolvedRoot)) {
        resolvedPaths.push(resolvedRoot)
      }
      match = PLUGIN_ROOT_VAR_TOKEN_RE.exec(text)
      continue
    }
    const candidateInput =
      suffix.startsWith('/') || suffix.startsWith('\\')
        ? suffix.replace(/^[/\\]+/, '')
        : `${resolvedRoot}${suffix}`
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
    match = PLUGIN_ROOT_VAR_TOKEN_RE.exec(text)
  }
  return { ok: true }
}

function isPathEscapingRoot(
  resolvedRoot: string,
  relPart: string,
): {
  escapes: boolean
  candidate: string
} {
  const candidate = resolve(resolvedRoot, relPart)
  const rel = relative(resolvedRoot, candidate)
  const escapes =
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    isAbsolute(rel)
  return { escapes, candidate }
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
      } else if (quote === '"' && ch === '\\' && i + 1 < command.length) {
        current += command[++i]!
      } else {
        current += ch
      }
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

  const pass1 = checkPluginVarMatches(
    resolvedRoot,
    commandOrPath,
    resolvedPaths,
  )
  if (!pass1.ok) {
    return pass1
  }

  // Also inspect shell-unquoted tokens:
  // 1) Re-check plugin root/data variables after quote removal so adjacent quoted
  //    forms like `"$CLAUDE_PLUGIN_ROOT"/../escape.sh`, `"${CLAUDE_PLUGIN_ROOT}"/../evil.sh`,
  //    and `'$CLAUDE_PLUGIN_ROOT'/../evil.sh` cannot bypass Pass 1.
  // 2) Inspect bare relative paths for `..` traversal
  //    (e.g. `sh ../escape.sh`, `node "../escape.js"`, `--script=../escape.sh`).
  for (const rawToken of tokenizeShellArgs(commandOrPath)) {
    const varCheck = checkPluginVarMatches(
      resolvedRoot,
      rawToken,
      resolvedPaths,
    )
    if (!varCheck.ok) {
      return varCheck
    }

    if (
      !rawToken.includes('..') ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawToken)
    ) {
      continue
    }
    // Check either the whole token or the RHS of a `--flag=value` / `VAR=value` token.
    const eqIdx = rawToken.indexOf('=')
    const pathCandidate =
      eqIdx > 0 && rawToken.slice(eqIdx + 1).includes('..')
        ? rawToken.slice(eqIdx + 1)
        : rawToken
    PLUGIN_ROOT_VAR_TOKEN_RE.lastIndex = 0
    if (PLUGIN_ROOT_VAR_TOKEN_RE.test(pathCandidate)) {
      // Already validated above via checkPluginVarMatches.
      continue
    }
    if (
      pathCandidate === '..' ||
      /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(pathCandidate)
    ) {
      const { escapes, candidate } = isPathEscapingRoot(
        resolvedRoot,
        pathCandidate,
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
  }

  return { ok: true, resolvedPaths }
}

/**
 * Throws an Error when a plugin hook command attempts to traverse outside
 * `CLAUDE_PLUGIN_ROOT` via `../`. Exported for cross-domain hookRunner wiring.
 */
export function assertPluginHookCommandContained(
  pluginRoot: string,
  command: string,
): void {
  const check = validatePluginRootContainment(pluginRoot, command)
  if (!check.ok) {
    throw new Error(check.reason)
  }
}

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
  /(?:\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT)([^\s"'`;&|<>()]*)/g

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
  let matchedVar = false

  PLUGIN_ROOT_VAR_TOKEN_RE.lastIndex = 0
  let match = PLUGIN_ROOT_VAR_TOKEN_RE.exec(commandOrPath)
  while (match !== null) {
    matchedVar = true
    const rawToken = match[0]
    const suffix = match[1] ?? ''
    if (suffix === '' || suffix === '/' || suffix === '\\') {
      resolvedPaths.push(resolvedRoot)
      match = PLUGIN_ROOT_VAR_TOKEN_RE.exec(commandOrPath)
      continue
    }
    const relPart = suffix.replace(/^[/\\]+/, '')
    const candidate = resolve(resolvedRoot, relPart)
    const rel = relative(resolvedRoot, candidate)
    if (
      rel === '..' ||
      rel.startsWith(`..${sep}`) ||
      rel.startsWith('../') ||
      isAbsolute(rel)
    ) {
      return {
        ok: false,
        offendingToken: rawToken,
        reason: `Path "${rawToken}" escapes CLAUDE_PLUGIN_ROOT (${resolvedRoot}) via parent directory traversal`,
      }
    }
    resolvedPaths.push(candidate)
    match = PLUGIN_ROOT_VAR_TOKEN_RE.exec(commandOrPath)
  }

  // Also check bare relative paths (when caller passes a file path directly rather than a shell command).
  if (
    !matchedVar &&
    !commandOrPath.includes(' ') &&
    commandOrPath.includes('..')
  ) {
    const candidate = resolve(resolvedRoot, commandOrPath)
    const rel = relative(resolvedRoot, candidate)
    if (
      rel === '..' ||
      rel.startsWith(`..${sep}`) ||
      rel.startsWith('../') ||
      isAbsolute(rel)
    ) {
      return {
        ok: false,
        offendingToken: commandOrPath,
        reason: `Path "${commandOrPath}" escapes CLAUDE_PLUGIN_ROOT (${resolvedRoot}) via parent directory traversal`,
      }
    }
    resolvedPaths.push(candidate)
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

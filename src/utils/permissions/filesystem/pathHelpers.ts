import { realpathSync } from 'fs'
import { homedir } from 'os'
import { basename, dirname, join, normalize, posix, sep } from 'path'
import { getOriginalCwd } from '../../../bootstrap/state.js'
import { getErrnoCode } from '../../errors.js'
import { getFsImplementation } from '../../fsOperations.js'
import { expandPath } from '../../path.js'
import { getPlatform } from '../../platform.js'
import { windowsPathToPosixPath } from '../../windowsPaths.js'
import type { PermissionDenyDecision } from '../PermissionResult.js'

/**
 * Dangerous files that should be protected from auto-editing.
 * These files can be used for code execution or data exfiltration.
 */
export const DANGEROUS_FILES = [
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.ripgreprc',
  '.mcp.json',
  '.claude.json',
  '.credentials.json',
  '.device-keys.json',
  '.config.json',
] as const

/**
 * Dangerous directories that should be protected from auto-editing.
 * These directories contain sensitive configuration or executable files.
 */
export const DANGEROUS_DIRECTORIES = [
  '.git',
  '.vscode',
  '.idea',
  '.claude',
] as const

// Always use / as the path separator per gitignore spec
// https://git-scm.com/docs/gitignore
export const DIR_SEP = posix.sep

/**
 * Resolve symlinks on `filePath` itself or, when the leaf does not exist yet,
 * walk up to the nearest existing ancestor, resolve it via `realpathSync`, and
 * re-attach the remaining trailing segments.
 */
export function resolvePathWithExistingAncestorRealpath(
  filePath: string,
): string {
  const normalized = normalize(filePath)
  try {
    // eslint-disable-next-line custom-rules/no-sync-fs -- permission check is sync
    return realpathSync(normalized)
  } catch {
    // Walk up until an existing ancestor resolves via realpathSync
  }
  const trailing: string[] = []
  let current = normalized
  for (;;) {
    const parent = dirname(current)
    if (parent === current) {
      return normalized
    }
    trailing.unshift(basename(current))
    current = parent
    try {
      // eslint-disable-next-line custom-rules/no-sync-fs -- permission check is sync
      const realParent = realpathSync(current)
      return normalize(join(realParent, ...trailing))
    } catch {
      // continue walking up
    }
  }
}

/**
 * Normalizes a path for case-insensitive comparison.
 * This prevents bypassing security checks using mixed-case paths on case-insensitive
 * filesystems (macOS/Windows) like `.cLauDe/Settings.locaL.json`.
 *
 * We always normalize to lowercase regardless of platform for consistent security.
 * @param path The path to normalize
 * @returns The lowercase path for safe comparison
 */
export function normalizeCaseForComparison(path: string): string {
  return path.toLowerCase()
}

/**
 * If filePath is inside a .claude/skills/{name}/ directory (project or global),
 * return the skill name and a session-allow pattern scoped to just that skill.
 * Used to offer a narrower "allow edits to this skill only" option in the
 * permission dialog and SDK suggestions, so iterating on one skill doesn't
 * require granting session access to all of .claude/ (settings.json, hooks/, etc.).
 */
export function getClaudeSkillScope(
  filePath: string,
): { skillName: string; pattern: string } | null {
  const absolutePath = expandPath(filePath)
  const absolutePathLower = normalizeCaseForComparison(absolutePath)

  const bases = [
    {
      dir: expandPath(join(getOriginalCwd(), '.claude', 'skills')),
      prefix: '/.claude/skills/',
    },
    {
      dir: expandPath(join(homedir(), '.claude', 'skills')),
      prefix: '~/.claude/skills/',
    },
  ]

  for (const { dir, prefix } of bases) {
    const dirLower = normalizeCaseForComparison(dir)
    // Try both path separators (Windows paths may not be normalized to /)
    for (const s of [sep, '/']) {
      if (absolutePathLower.startsWith(dirLower + s.toLowerCase())) {
        // Match on lowercase, but slice the ORIGINAL path so the skill name
        // preserves case (pattern matching downstream is case-sensitive)
        const rest = absolutePath.slice(dir.length + s.length)
        const slash = rest.indexOf('/')
        const bslash = sep === '\\' ? rest.indexOf('\\') : -1
        const cut =
          slash === -1
            ? bslash
            : bslash === -1
              ? slash
              : Math.min(slash, bslash)
        // Require a separator: file must be INSIDE the skill dir, not a
        // file directly under skills/ (no skill scope for that)
        if (cut <= 0) return null
        const skillName = rest.slice(0, cut)
        // Reject traversal and empty. Use includes('..') not === '..' to
        // match step 1.6's ruleContent.includes('..') guard: a skillName like
        // 'v2..beta' would otherwise produce a suggestion step 1.7 emits but
        // step 1.6 always rejects (dead suggestion, infinite re-prompt).
        if (!skillName || skillName === '.' || skillName.includes('..')) {
          return null
        }
        // Reject glob metacharacters. skillName is interpolated into a
        // gitignore pattern consumed by ignore().add() in matchingRuleForInput
        // at step 1.6. A directory literally named '*' (valid on POSIX) would
        // produce '/.claude/skills/*/**' which matches ALL skills. Return null
        // to fall through to generateSuggestions() instead.
        if (/[*?[\]]/.test(skillName)) return null
        return { skillName, pattern: prefix + skillName + '/**' }
      }
    }
  }

  return null
}

/**
 * Cross-platform relative path calculation that returns POSIX-style paths.
 * Handles Windows path conversion internally.
 * @param from The base path
 * @param to The target path
 * @returns A POSIX-style relative path
 */
export function relativePath(from: string, to: string): string {
  if (getPlatform() === 'windows') {
    // Convert Windows paths to POSIX for consistent comparison
    const posixFrom = windowsPathToPosixPath(from)
    const posixTo = windowsPathToPosixPath(to)
    return posix.relative(posixFrom, posixTo)
  }
  // Use POSIX paths directly
  return posix.relative(from, to)
}

/**
 * densable KDt @179666652 — `return !(n.servedCall===true && e.behavior==="allow")`.
 * Served CCR/remote must not keep implicit internal-path allows (plan files,
 * session memory, etc.); those fall through to the next permission check.
 */
export function shouldHonorAllowForServedCall(
  result: { behavior: string },
  context: { servedCall?: boolean },
): boolean {
  return !(context.servedCall === true && result.behavior === 'allow')
}

/**
 * densable `Cl` @179665171 — hop walk could not determine the landing.
 * `e==="write to"?"write":"read"`. decisionReason type other, gold `Rln`.
 */
export function unresolvedPathDeny(
  verb: 'read from' | 'write to',
  path: string,
): PermissionDenyDecision {
  const action = verb === 'write to' ? 'write' : 'read'
  return {
    behavior: 'deny',
    message: `Refusing to ${action} ${path}: where it leads on disk could not be determined (a link on the way could not be examined, or the links do not resolve).`,
    decisionReason: {
      type: 'other',
      reason: 'Unresolved symlink hop during permission path walk',
    },
  }
}

/**
 * densable `pct` @179663773 — permission-layer deny when the write spelling
 * is a symlink leaf. Opener DH is not equivalent (Linux hops include the
 * spelling so parentApproved succeeds and skips the lstat).
 */
export function denySymlinkLeafWrite(
  filePath: string,
): PermissionDenyDecision | null {
  const requested = expandPath(filePath)
  const fsImpl = getFsImplementation()
  let leafIsSymlink = false
  try {
    leafIsSymlink = fsImpl.lstatSync(requested).isSymbolicLink()
  } catch (error) {
    const code = getErrnoCode(error)
    if (code === 'ENOENT') return null
    // unreadable leaf: gold pct still fires when leafIsSymlink was set by the
    // hop walker; lstat failure here is not a hop. Do not invent deny.
    return null
  }
  if (!leafIsSymlink) return null
  let landing: string | undefined
  let unresolved = false
  try {
    landing = fsImpl.realpathSync(requested)
  } catch {
    unresolved = true
  }
  const target = unresolved
    ? 'a target that could not be determined'
    : (landing ?? requested)
  return {
    behavior: 'deny',
    message: `Refusing to write ${requested}: it is a symbolic link. Write to the link's target path instead: ${target}.`,
    decisionReason: {
      type: 'other',
      reason: 'Write target is a symbolic link',
    },
    ...(!unresolved && landing !== undefined ? { blockedPath: landing } : {}),
  }
}

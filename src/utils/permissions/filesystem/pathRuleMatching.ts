import { lstatSync, realpathSync } from 'fs'
import ignore from 'ignore'
import { homedir } from 'os'
import { posix } from 'path'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { FILE_READ_TOOL_NAME } from 'src/tools/FileReadTool/prompt.js'
import { getOriginalCwd } from '../../../bootstrap/state.js'
import type { ToolPermissionContext } from '../../../Tool.js'
import { getCwd } from '../../cwd.js'
import { expandPath } from '../../path.js'
import { getPlatform } from '../../platform.js'
import { getSettingsRootPathForSource } from '../../settings/settings.js'
import { windowsPathToPosixPath } from '../../windowsPaths.js'
import type { PermissionRule, PermissionRuleSource } from '../PermissionRule.js'
import { getRuleByContentsForToolName } from '../ruleMatching.js'
import { matchWildcardPattern } from '../shellRuleMatching.js'
import {
  DIR_SEP,
  relativePath,
  resolvePathWithExistingAncestorRealpath,
} from './pathHelpers.js'
import { workingDirPathsForPermission } from './workingDirectories.js'

/** densable `kJn` — settings/cwd root for a permission rule source. */
export function rootPathForSource(source: PermissionRuleSource): string {
  switch (source) {
    case 'cliArg':
    case 'command':
    case 'session':
    case 'mcpServerPolicy':
    case 'toolsNarrowing':
    case 'hostCredential':
      return expandPath(getOriginalCwd())
    case 'userSettings':
    case 'policySettings':
    case 'projectSettings':
    case 'localSettings':
    case 'flagSettings':
      return getSettingsRootPathForSource(source)
  }
}

function prependDirSep(path: string): string {
  return posix.join(DIR_SEP, path)
}

function normalizePatternToPath({
  patternRoot,
  pattern,
  rootPath,
}: {
  patternRoot: string
  pattern: string
  rootPath: string
}): string | null {
  // If the pattern root + pattern combination starts with our reference root
  const fullPattern = posix.join(patternRoot, pattern)
  if (patternRoot === rootPath) {
    // If the pattern root exactly matches our reference root no need to change
    return prependDirSep(pattern)
  } else if (fullPattern.startsWith(`${rootPath}${DIR_SEP}`)) {
    // Extract the relative part
    const relativePart = fullPattern.slice(rootPath.length)
    return prependDirSep(relativePart)
  } else {
    // Handle patterns that are inside the reference root but not starting with it
    const relativePathStr = posix.relative(rootPath, patternRoot)
    if (
      !relativePathStr ||
      relativePathStr.startsWith(`..${DIR_SEP}`) ||
      relativePathStr === '..'
    ) {
      // Pattern is outside the reference root, so it can be skipped
      return null
    } else {
      const relativePattern = posix.join(relativePathStr, pattern)
      return prependDirSep(relativePattern)
    }
  }
}

export function normalizePatternsToPath(
  patternsByRoot: Map<string | null, string[]>,
  root: string,
): string[] {
  // null root means the pattern can match anywhere
  const result = new Set(patternsByRoot.get(null) ?? [])

  for (const [patternRoot, patterns] of patternsByRoot.entries()) {
    if (patternRoot === null) {
      // already added
      continue
    }

    // Check each pattern to see if the full path starts with our reference root
    for (const pattern of patterns) {
      const normalizedPattern = normalizePatternToPath({
        patternRoot,
        pattern,
        rootPath: root,
      })
      if (normalizedPattern) {
        result.add(normalizedPattern)
      }
    }
  }
  return Array.from(result)
}

/**
 * Collects all deny rules for file read permissions and returns their ignore patterns
 * Each pattern must be resolved relative to its root (map key)
 * Null keys are used for patterns that don't have a root
 *
 * This is used to hide files that are blocked by Read deny rules.
 *
 * @param toolPermissionContext
 */
export function getFileReadIgnorePatterns(
  toolPermissionContext: ToolPermissionContext,
): Map<string | null, string[]> {
  const patternsByRoot = getPatternsByRoot(
    toolPermissionContext,
    'read',
    'deny',
  )
  const result = new Map<string | null, string[]>()
  for (const [patternRoot, patternMap] of patternsByRoot.entries()) {
    result.set(patternRoot, Array.from(patternMap.keys()))
  }

  return result
}

/**
 * densable `$ep` / `xdn` — resolve a permission path pattern against its rule
 * source root (// → fs root, ~/ → home, / → settings root, else cwd-relative).
 * Exported for densable Cd `uCb` (path-glob match outside ignore engine).
 */
export function patternWithRoot(
  pattern: string,
  source: PermissionRuleSource,
): {
  relativePattern: string
  root: string | null
} {
  if (pattern.startsWith(`${DIR_SEP}${DIR_SEP}`)) {
    // Patterns starting with // resolve relative to /
    const patternWithoutDoubleSlash = pattern.slice(1)

    // On Windows, check if this is a POSIX-style drive path like //c/Users/...
    // Note: UNC paths (//server/share) will not match this regex and will be treated
    // as root-relative patterns, which may need separate handling in the future
    if (
      getPlatform() === 'windows' &&
      patternWithoutDoubleSlash.match(/^\/[a-z]\//i)
    ) {
      // Convert POSIX path to Windows format
      // The pattern is like /c/Users/... so we convert it to C:\Users\...
      const driveLetter = patternWithoutDoubleSlash[1]?.toUpperCase() ?? 'C'
      // Keep the pattern in POSIX format since relativePath returns POSIX paths
      const pathAfterDrive = patternWithoutDoubleSlash.slice(2)

      // Extract the drive root (C:\) and the rest of the pattern
      const driveRoot = `${driveLetter}:\\`
      const relativeFromDrive = pathAfterDrive.startsWith('/')
        ? pathAfterDrive.slice(1)
        : pathAfterDrive

      return {
        relativePattern: relativeFromDrive,
        root: driveRoot,
      }
    }

    return {
      relativePattern: patternWithoutDoubleSlash,
      root: DIR_SEP,
    }
  } else if (pattern.startsWith(`~${DIR_SEP}`)) {
    // Patterns starting with ~/ resolve relative to homedir
    return {
      relativePattern: pattern.slice(1),
      root: homedir().normalize('NFC'),
    }
  } else if (pattern.startsWith(DIR_SEP)) {
    // Patterns starting with / resolve relative to the directory where settings are stored (without .claude/)
    return {
      relativePattern: pattern,
      root: rootPathForSource(source),
    }
  }
  // No root specified, put it with all the other patterns
  // Normalize patterns that start with "./" to remove the prefix
  // This ensures that patterns like "./.env" match files like ".env"
  let normalizedPattern = pattern
  if (pattern.startsWith(`.${DIR_SEP}`)) {
    normalizedPattern = pattern.slice(2)
  }
  return {
    relativePattern: normalizedPattern,
    root: null,
  }
}

/**
 * densable `n1d` — normalize path patterns before ignore/o1d.
 * Collapse `//`, preserve empty/`/**`, escape BOM-prefixed `!`/`#`.
 */
function normalizePermissionPattern(pattern: string): string {
  const collapsed = pattern.replace(/\/{2,}/g, '/')
  if (/^\s*(?:\/\*\*)?$/.test(collapsed)) {
    return collapsed
  }
  return collapsed
    .replace(/^\uFEFF([!#]?)/, (_m, lead: string) => (lead ? `\\${lead}` : ''))
    .replace(/^\uFEFF/, '[\uFEFF]')
}

/**
 * densable `o1d` — strip `/**` for the ignore engine, with allow-only
 * single-segment cwd anchoring.
 *
 * - `src/**` + allow → `/src` (cwd-root only; not any-depth)
 * - `src/**` + deny/ask → `src` (any-depth, densable pre-214 behavior)
 * - `foo/bar/**` → `foo/bar` (multi-segment; no extra anchor)
 * - bare `/**` → `/**`
 */
export function adjustPermissionPatternForIgnore(
  pattern: string,
  allowMode: boolean,
): string {
  if (!pattern.endsWith('/**')) {
    return pattern
  }
  const without = pattern.slice(0, -3)
  if (!/[^/]/.test(without)) {
    return '/**'
  }
  // Multi-segment, non-allow, or gitignore negation/comment prefixes stay unanchored
  if (without.includes('/') || !allowMode || /^[!#]/.test(without)) {
    return without
  }
  // Single-segment allow: anchor at pattern root (cwd when root is null)
  return `/${without}`
}

/**
 * densable `PXi` — true when pattern contains an unescaped `*`.
 * Patterns ending with `:*` (tool content separator) are not wildcards here.
 */
function patternHasUnescapedStar(pattern: string): boolean {
  if (pattern.endsWith(':*')) {
    return false
  }
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '*') {
      let backslashes = 0
      let j = i - 1
      while (j >= 0 && pattern[j] === '\\') {
        backslashes++
        j--
      }
      if (backslashes % 2 === 0) {
        return true
      }
    }
  }
  return false
}

function getPatternsByRoot(
  toolPermissionContext: ToolPermissionContext,
  toolType: 'edit' | 'read',
  behavior: 'allow' | 'deny' | 'ask',
): Map<string | null, Map<string, PermissionRule>> {
  const toolName = (() => {
    switch (toolType) {
      case 'edit':
        // Apply Edit tool rules to any tool editing files
        return FILE_EDIT_TOOL_NAME
      case 'read':
        // Apply Read tool rules to any tool reading files
        return FILE_READ_TOOL_NAME
    }
  })()

  const rules = getRuleByContentsForToolName(
    toolPermissionContext,
    toolName,
    behavior,
  )
  // Resolve rules relative to path based on source
  const patternsByRoot = new Map<string | null, Map<string, PermissionRule>>()
  for (const [pattern, rule] of rules.entries()) {
    const { relativePattern, root } = patternWithRoot(pattern, rule.source)
    // densable APs: store n1d-normalized pattern keys
    const normalized = normalizePermissionPattern(relativePattern)
    let patternsForRoot = patternsByRoot.get(root)
    if (patternsForRoot === undefined) {
      patternsForRoot = new Map<string, PermissionRule>()
      patternsByRoot.set(root, patternsForRoot)
    }
    // Store the rule keyed by the root
    patternsForRoot.set(normalized, rule)
  }
  return patternsByRoot
}

/**
 * Official 2.1.325 #2321 (`Ffn` / `Cc` @284817729):
 * Resolve base roots for relative path rules (e.g. `Read(./.env)`):
 * - For `allow` rules: only current `cwd` (unchanged).
 * - For `deny` and `ask` rules: `cwd`, `originalCwd` (project root even after
 *   `cd`), and every directory in `additionalWorkingDirectories` (plus their
 *   canonical symlink targets when distinct).
 */
function getRealNonSymlinkDir(dirPath: string): string | null {
  try {
    // eslint-disable-next-line custom-rules/no-sync-fs -- permission check is sync
    const st = lstatSync(dirPath)
    if (st.isSymbolicLink()) return null
    // eslint-disable-next-line custom-rules/no-sync-fs -- permission check is sync
    const real = realpathSync(dirPath)
    return real !== dirPath ? real : null
  } catch {
    return null
  }
}

/**
 * Resolve OS-level ancestor symlinks (e.g. macOS `/var` -> `/private/var`,
 * `/tmp` -> `/private/tmp`) for an absolute (`//...`) allow pattern WITHOUT
 * following symlinks at the rule's own directory or leaf file, so realpath
 * containment works across macOS symlinked temp roots while blocking symlink
 * escapes inside or at the allowed root.
 */
function canonicalizeAbsoluteAllowPattern(pattern: string): string | null {
  if (!pattern.startsWith(DIR_SEP)) return null
  if (pattern.endsWith('/**')) {
    const dirPart = pattern.slice(0, -3)
    if (!dirPart || dirPart === DIR_SEP || /[*?[\]]/.test(dirPart)) {
      return null
    }
    const realDir = getRealNonSymlinkDir(dirPart)
    if (realDir) return `${realDir}/**`
    return null
  }
  if (/[*?[\]]/.test(pattern)) return null
  const parentDir = posix.dirname(pattern)
  if (!parentDir || parentDir === DIR_SEP) return null
  const realParent = getRealNonSymlinkDir(parentDir)
  if (!realParent) return null
  return posix.join(realParent, posix.basename(pattern))
}

function getRelativeRuleCandidateRoots(
  behavior: 'allow' | 'deny' | 'ask',
  toolPermissionContext: ToolPermissionContext,
): string[] {
  const cwd = getCwd()
  if (behavior === 'allow') {
    const realCwd = getRealNonSymlinkDir(cwd)
    return realCwd ? [cwd, realCwd] : [cwd]
  }
  const roots = new Set<string>([cwd, getOriginalCwd()])
  for (const addedDir of toolPermissionContext.additionalWorkingDirectories.keys()) {
    if (addedDir && !addedDir.includes('\0')) {
      roots.add(addedDir)
      for (const resolved of workingDirPathsForPermission(addedDir)) {
        if (resolved && !resolved.includes('\0')) {
          roots.add(resolved)
        }
      }
    }
  }
  for (const resolvedOriginal of workingDirPathsForPermission(
    getOriginalCwd(),
  )) {
    if (resolvedOriginal && !resolvedOriginal.includes('\0')) {
      roots.add(resolvedOriginal)
    }
  }
  return Array.from(roots)
}

type CompiledRootBucket = {
  effectivePatternMap: Map<string, PermissionRule>
  ig: ReturnType<typeof ignore>
  candidateRoots: string[] | null
}

type CompiledRuleIndex = {
  buckets: CompiledRootBucket[]
  relativeRoots: string[]
}

const MAX_COMPILED_CACHE_ENTRIES = 16
const compiledRuleIndexCache = new WeakMap<
  object,
  Map<string, CompiledRuleIndex>
>()

function getCompiledRuleIndex(
  toolPermissionContext: ToolPermissionContext,
  toolType: 'edit' | 'read',
  behavior: 'allow' | 'deny' | 'ask',
): CompiledRuleIndex {
  const rulesSource =
    behavior === 'allow'
      ? toolPermissionContext.alwaysAllowRules
      : behavior === 'deny'
        ? toolPermissionContext.alwaysDenyRules
        : toolPermissionContext.alwaysAskRules
  const cwd = getCwd()
  const originalCwd = getOriginalCwd()
  const addDirsKey =
    behavior === 'allow'
      ? ''
      : Array.from(toolPermissionContext.additionalWorkingDirectories.keys())
          .sort()
          .join('\0')
  const rulesSig = Object.entries(rulesSource)
    .map(([src, arr]) => `${src}:${arr.join('\x1f')}`)
    .join('\x1e')
  const cacheKey = `${toolType}\0${behavior}\0${cwd}\0${originalCwd}\0${addDirsKey}\0${rulesSig}`

  let byKey = compiledRuleIndexCache.get(rulesSource)
  if (byKey) {
    const cached = byKey.get(cacheKey)
    if (cached !== undefined) return cached
  }

  const patternsByRoot = getPatternsByRoot(
    toolPermissionContext,
    toolType,
    behavior,
  )
  const allowMode = behavior === 'allow'
  const relativeRoots = getRelativeRuleCandidateRoots(
    behavior,
    toolPermissionContext,
  )

  const buckets: CompiledRootBucket[] = []
  for (const [root, patternMap] of patternsByRoot.entries()) {
    const effectivePatternMap = new Map<string, PermissionRule>(patternMap)
    if (allowMode && root === DIR_SEP) {
      for (const [pattern, rule] of patternMap.entries()) {
        const canonical = canonicalizeAbsoluteAllowPattern(pattern)
        if (canonical && !effectivePatternMap.has(canonical)) {
          effectivePatternMap.set(canonical, rule)
        }
      }
    }
    const patterns = Array.from(effectivePatternMap.keys()).map(pattern =>
      adjustPermissionPatternForIgnore(pattern, allowMode),
    )
    const ig = ignore().add(patterns)
    let candidateRoots: string[] | null = null
    if (root !== null) {
      const realRoot =
        allowMode && root !== DIR_SEP ? getRealNonSymlinkDir(root) : null
      candidateRoots = realRoot ? [root, realRoot] : [root]
    }
    buckets.push({ effectivePatternMap, ig, candidateRoots })
  }

  const compiled: CompiledRuleIndex = { buckets, relativeRoots }
  if (!byKey) {
    byKey = new Map()
    compiledRuleIndexCache.set(rulesSource, byKey)
  }
  if (byKey.size >= MAX_COMPILED_CACHE_ENTRIES) {
    const oldest = byKey.keys().next().value
    if (oldest !== undefined) byKey.delete(oldest)
  }
  byKey.set(cacheKey, compiled)
  return compiled
}

export function matchingRuleForInput(
  path: string,
  toolPermissionContext: ToolPermissionContext,
  toolType: 'edit' | 'read',
  behavior: 'allow' | 'deny' | 'ask',
): PermissionRule | null {
  let fileAbsolutePath = expandPath(path)

  // On Windows, convert to POSIX format to match against permission patterns
  if (getPlatform() === 'windows' && fileAbsolutePath.includes('\\')) {
    fileAbsolutePath = windowsPathToPosixPath(fileAbsolutePath)
  }

  // Official 2.1.333 (#268, gold `St()` WeakMap cache): reuse compiled `ignore`
  // instances and resolved roots across calls for the same rules object + cwd
  // so post-filtering thousands of Grep matches never freezes the event loop.
  const { buckets, relativeRoots } = getCompiledRuleIndex(
    toolPermissionContext,
    toolType,
    behavior,
  )

  for (const { effectivePatternMap, ig, candidateRoots } of buckets) {
    const rootsToCheck = candidateRoots ?? relativeRoots

    for (const candidateRoot of rootsToCheck) {
      // Use cross-platform relative path helper for POSIX-style patterns
      const relativePathStr = relativePath(
        candidateRoot,
        fileAbsolutePath ?? getCwd(),
      )

      if (
        relativePathStr === '..' ||
        relativePathStr.startsWith(`..${DIR_SEP}`) ||
        posix.isAbsolute(relativePathStr)
      ) {
        // The path is outside the root, so ignore it
        continue
      }

      // Important: ig.test throws if you give it an empty string
      if (!relativePathStr) {
        continue
      }

      const igResult = ig.test(relativePathStr)

      if (igResult.ignored && igResult.rule) {
        // densable zw reverse-map of ignore pattern → original rule
        const matched = igResult.rule.pattern
        const withWildcard = `${matched}/**`
        // For allow + single-segment (`/src` from `src/**`), do NOT recover via
        // bare `src/**` any-depth branch — only via leading-`/` reverse map.
        if (
          effectivePatternMap.has(withWildcard) &&
          (matched.includes('/') || behavior !== 'allow')
        ) {
          return effectivePatternMap.get(withWildcard) ?? null
        }
        if (matched.startsWith('/')) {
          const singleSegmentOriginal = `${matched.slice(1)}/**`
          if (effectivePatternMap.has(singleSegmentOriginal)) {
            return effectivePatternMap.get(singleSegmentOriginal) ?? null
          }
        }
        return effectivePatternMap.get(matched) ?? null
      }
    }
  }

  // No matching rule found
  return null
}

/**
 * Match an `allow` rule ONLY when ALL path spellings (original path, every
 * symlink hop in `pathsToCheck`, and existing-ancestor realpath) satisfy an
 * allow rule, enforcing symlink containment inside allowed roots.
 */
export function matchingAllowRuleForAllPaths(
  rawPath: string,
  pathsToCheck: readonly string[],
  toolPermissionContext: ToolPermissionContext,
  toolType: 'edit' | 'read',
): PermissionRule | null {
  const expanded = expandPath(rawPath)
  const resolved = resolvePathWithExistingAncestorRealpath(expanded)
  const allPaths = Array.from(new Set([rawPath, ...pathsToCheck, resolved]))
  let firstMatch: PermissionRule | null = null
  for (const candidate of allPaths) {
    const match = matchingRuleForInput(
      candidate,
      toolPermissionContext,
      toolType,
      'allow',
    )
    if (!match) {
      return null
    }
    firstMatch ??= match
  }
  return firstMatch
}

/**
 * densable `hqe` / export `matchesPathRule` — session-root path match with
 * **allow-style** single-segment `dir/**` anchoring (always `o1d(..., true)`).
 * Used by File/Notebook preparePermissionMatcher for hook `if:` (#44).
 *
 * Falls back to `matchWildcardPattern` for leading-`*` patterns or pure
 * literals without unescaped `*` (densable `$ce` path).
 */
export function matchesPathRule(pattern: string, path: string): boolean {
  let fileAbsolutePath = expandPath(path)
  if (getPlatform() === 'windows' && fileAbsolutePath.includes('\\')) {
    fileAbsolutePath = windowsPathToPosixPath(fileAbsolutePath)
  }

  const { relativePattern, root } = patternWithRoot(pattern, 'session')
  const ignorePattern = adjustPermissionPatternForIgnore(
    normalizePermissionPattern(relativePattern),
    true,
  )
  const patternRoot = root ?? getCwd()
  const relativePathStr = relativePath(patternRoot, fileAbsolutePath)

  if (
    relativePathStr &&
    relativePathStr !== '..' &&
    !relativePathStr.startsWith(`..${DIR_SEP}`) &&
    !posix.isAbsolute(relativePathStr) &&
    ignore().add(ignorePattern).test(relativePathStr).ignored
  ) {
    return true
  }

  const trimmed = pattern.trim()
  const noUnescapedStar =
    !patternHasUnescapedStar(trimmed) && !trimmed.endsWith(':*')
  if (trimmed.startsWith('*') || noUnescapedStar) {
    return matchWildcardPattern(trimmed, path)
  }
  return false
}

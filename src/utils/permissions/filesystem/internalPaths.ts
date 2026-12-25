import { createHash, randomBytes } from 'crypto'
import { realpathSync } from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, join, normalize, resolve, sep } from 'path'
import {
  hasAutoMemPathOverride,
  isAutoMemoryEnabled,
  isAutoMemPath,
} from 'src/memdir/paths.js'
import { isAgentMemoryPath } from 'src/tools/AgentTool/agentMemory.js'
import {
  getInlinePlugins,
  getInlinePluginsNoMcp,
  getOriginalCwd,
  getSessionId,
  memoryToggledOff,
} from '../../../bootstrap/state.js'
import {
  resolveResumedScratchpadDir,
  resolveRosyMittenMode,
} from '../../../bootstrap/state/sessionLifecycle.js'
import {
  checkStatsigFeatureGate_CACHED_MAY_BE_STALE,
  getFeatureValue_CACHED_MAY_BE_STALE,
} from '../../../services/analytics/growthbook.js'
import { getCwd } from '../../cwd.js'
import { assertTempDirAllowedInDiskless } from '../../disklessGuards.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from '../../envUtils.js'
import {
  getFsImplementation,
  getPathsForPermissionCheck,
} from '../../fsOperations.js'
import { sanitizePath } from '../../path.js'
import { getPlanSlug, getPlansDirectory } from '../../plans.js'
import { getPlatform } from '../../platform.js'
import { getProjectDir } from '../../sessionPaths.js'
import { getToolResultsDir } from '../../toolResultStorage.js'
import type { PermissionResult } from '../PermissionResult.js'
import {
  createHostMemoized,
  getFilesystemHostState,
  getScratchpadDirBySessionId,
} from './hostState.js'
import {
  DANGEROUS_DIRECTORIES,
  DANGEROUS_FILES,
  normalizeCaseForComparison,
} from './pathHelpers.js'

declare const MACRO: { VERSION: string }

// Check if file is the plan file for the current session
function isSessionPlanFile(absolutePath: string): boolean {
  // Check if path is a plan file for this session (main or agent-specific)
  // Main plan file: {plansDir}/{planSlug}.md
  // Agent plan file: {plansDir}/{planSlug}-agent-{agentId}.md
  const expectedPrefix = join(getPlansDirectory(), getPlanSlug())
  // SECURITY: Normalize to prevent path traversal bypasses via .. segments
  const normalizedPath = normalize(absolutePath)
  return (
    normalizedPath.startsWith(expectedPrefix) && normalizedPath.endsWith('.md')
  )
}

/**
 * Returns the session memory directory path for the current session with trailing separator.
 * Path format: {projectDir}/{sessionId}/session-memory/
 */
export function getSessionMemoryDir(): string {
  return join(getProjectDir(getCwd()), getSessionId(), 'session-memory') + sep
}

/**
 * Returns the session memory file path for the current session.
 * Path format: {projectDir}/{sessionId}/session-memory/summary.md
 */
export function getSessionMemoryPath(): string {
  return join(getSessionMemoryDir(), 'summary.md')
}

// Check if file is within the session memory directory
function isSessionMemoryPath(absolutePath: string): boolean {
  // SECURITY: Normalize to prevent path traversal bypasses via .. segments
  const normalizedPath = normalize(absolutePath)
  return normalizedPath.startsWith(getSessionMemoryDir())
}

/**
 * Check if file is within the current project's directory.
 * Path format: ~/.claude/projects/{sanitized-cwd}/...
 */
function isProjectDirPath(absolutePath: string): boolean {
  const projectDir = getProjectDir(getCwd())
  // SECURITY: Normalize to prevent path traversal bypasses via .. segments
  const normalizedPath = normalize(absolutePath)
  return (
    normalizedPath === projectDir || normalizedPath.startsWith(projectDir + sep)
  )
}

/** Official Mu — FS Tr() latch reason. */
const MEMORY_ACCESS_BLOCKED_BY_PAUSE = 'memory access blocked by /pause-memory'

/**
 * Official Cr(path)&&Tr() — isAutoMemPath && memoryToggledOff.
 * Deny before project/auto-mem allow carve-outs.
 */
function denyIfAutoMemoryPaused(
  normalizedPath: string,
  kind: 'read' | 'write',
): PermissionResult | undefined {
  if (!isAutoMemPath(normalizedPath) || !memoryToggledOff()) {
    return undefined
  }
  return {
    behavior: 'deny',
    message:
      kind === 'read'
        ? 'Cannot read memory while it is paused. Run /pause-memory to resume automemory.'
        : 'Cannot write to memory while it is paused. Run /pause-memory to resume automemory.',
    decisionReason: {
      type: 'safetyCheck',
      reason: MEMORY_ACCESS_BLOCKED_BY_PAUSE,
      classifierApprovable: false,
    },
  }
}

/**
 * Checks if the scratchpad directory feature is enabled.
 * The scratchpad is a per-session directory for Claude to write temporary files.
 * densable `Jw`: the tengu_scratch gate, else Artifact tool eligibility (`Rms`).
 */
export function isScratchpadEnabled(): boolean {
  if (checkStatsigFeatureGate_CACHED_MAY_BE_STALE('tengu_scratch')) return true
  const { isArtifactToolEligible } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../artifactUrl.js') as typeof import('../../artifactUrl.js')
  return isArtifactToolEligible()
}

/**
 * Returns the user-specific Claude temp directory name.
 * On Unix: 'claude-{uid}' to prevent multi-user permission conflicts
 * On Windows: 'claude' (tmpdir() is already per-user)
 */
export function getClaudeTempDirName(): string {
  if (getPlatform() === 'windows') {
    return 'claude'
  }
  // Use UID to create per-user directories, preventing permission conflicts
  // when multiple users share the same /tmp directory
  const uid = process.getuid?.() ?? 0
  return `claude-${uid}`
}

// Memoized per-host: called per-tool from permission checks (yoloClassifier, sandbox-adapter)
// and per-turn from BashTool prompt. Inputs (CLAUDE_CODE_TMPDIR env + platform) are
// fixed at startup, and the realpath of the system tmp dir does not change mid-session.
const getClaudeTempDirMemoized = createHostMemoized<[], string, undefined>(
  () => getFilesystemHostState().claudeTempDirCache,
  function getClaudeTempDirImpl(): string {
    // tmpdir() honors $TMPDIR so non-/tmp environments (Termux/Android, containers)
    // work out of the box; CLAUDE_CODE_TMPDIR still wins if explicitly set.
    const baseTmpDir = process.env.CLAUDE_CODE_TMPDIR || tmpdir()

    // Resolve symlinks in the full Claude temp directory (e.g., /tmp -> /private/tmp
    // on macOS, AND %LOCALAPPDATA%\Temp\claude junction/symlink on Windows — #162).
    // Resolving only baseTmpDir left a junction at Temp\claude unresolved and caused
    // endless loops in Claude Desktop Code sessions.
    const fs = getFsImplementation()
    const tempDirName = getClaudeTempDirName()
    // Official 2.1.339 (#64): On Windows, expand 8.3 short paths (e.g. RUNNER~1)
    // in %TEMP% to long names via `realpathSync.native` unless
    // `CLAUDE_CODE_HOST_SHORT_TEMP_DIRS` is set.
    const resolveTempRealpath = (p: string): string => {
      if (
        process.platform === 'win32' &&
        !isEnvTruthy(process.env.CLAUDE_CODE_HOST_SHORT_TEMP_DIRS) &&
        typeof realpathSync.native === 'function'
      ) {
        return realpathSync.native(p)
      }
      return fs.realpathSync(p)
    }

    let resolvedBaseTmpDir = baseTmpDir
    try {
      resolvedBaseTmpDir = resolveTempRealpath(baseTmpDir)
    } catch {
      // If resolution fails, use the original path
    }
    const candidateClaudeDir = join(resolvedBaseTmpDir, tempDirName)
    let resolvedClaudeDir = candidateClaudeDir
    try {
      fs.mkdirSync(candidateClaudeDir)
      resolvedClaudeDir = resolveTempRealpath(candidateClaudeDir)
    } catch {
      try {
        resolvedClaudeDir = resolveTempRealpath(candidateClaudeDir)
      } catch {
        // Keep candidateClaudeDir if it cannot yet be created/resolved
      }
    }

    return resolvedClaudeDir.endsWith(sep)
      ? resolvedClaudeDir
      : resolvedClaudeDir + sep
  },
)

/**
 * Returns the Claude temp directory path with symlinks resolved.
 * Uses TMPDIR env var if set, otherwise:
 * - On Unix: /tmp/claude-{uid}/ (resolved to /private/tmp/claude-{uid}/ on macOS)
 * - On Windows: {tmpdir}/claude/ (e.g., C:\Users\{user}\AppData\Local\Temp\claude\)
 * This is a per-user temporary directory used by Claude Code for all temp files.
 *
 * NOTE: We resolve symlinks to ensure this path matches the resolved paths used
 * in permission checks. On macOS, /tmp is a symlink to /private/tmp, so without
 * resolution, paths like /tmp/claude-{uid}/... wouldn't match /private/tmp/claude-{uid}/...
 */
export const getClaudeTempDir: typeof getClaudeTempDirMemoized =
  Object.defineProperty(
    function getClaudeTempDir(): string {
      assertTempDirAllowedInDiskless()
      return getClaudeTempDirMemoized()
    },
    'cache',
    {
      enumerable: true,
      get(): Map<undefined, string> {
        return getClaudeTempDirMemoized.cache
      },
    },
  ) as typeof getClaudeTempDirMemoized

/**
 * Root for bundled-skill file extraction (see bundledSkills.ts).
 *
 * SECURITY: The per-process random nonce is the load-bearing defense here.
 * Every other path component (uid, VERSION, skill name, file keys) is public
 * knowledge, so without it a local attacker can pre-create the tree on a
 * shared /tmp — sticky bit prevents deletion, not creation — and either
 * symlink an intermediate directory (O_NOFOLLOW only checks the final
 * component) or own a parent dir and swap file contents post-write for prompt
 * injection via the read allowlist. diskOutput.ts gets the same property from
 * the session-ID UUID in its path.
 *
 * Memoized per-host so the extraction writes and the permission check agree on the
 * path for the life of the host. Version-scoped so stale extractions from
 * other binaries don't fall under the allowlist.
 */
export const getBundledSkillsRoot = createHostMemoized<[], string, undefined>(
  () => getFilesystemHostState().bundledSkillsRootCache,
  function getBundledSkillsRoot(): string {
    const nonce = randomBytes(16).toString('hex')
    const version = typeof MACRO !== 'undefined' ? MACRO.VERSION : '0.0.0'
    return join(getClaudeTempDir(), 'bundled-skills', version, nonce)
  },
)

const WINDOWS_MAX_TEMP_SEGMENT_LEN = 32

/**
 * Official s0() (#1597): bound sanitized cwd segment on Windows so
 * getProjectTempDir() + session/scratchpad/task paths stay well below 260 chars.
 */
export function boundProjectTempSegmentForWindows(
  sanitized: string,
  baseDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return sanitized
  const budget = Math.max(
    16,
    Math.min(WINDOWS_MAX_TEMP_SEGMENT_LEN, 240 - baseDir.length - 48),
  )
  if (sanitized.length <= budget) return sanitized
  const hash = createHash('sha256').update(sanitized).digest('hex').slice(0, 8)
  const prefixLen = Math.max(1, budget - 9)
  return `${sanitized.slice(0, prefixLen)}-${hash}`
}

/**
 * Returns the project temp directory path with trailing separator.
 * Path format: /tmp/claude-{uid}/{sanitized-cwd}/
 */
export function getProjectTempDir(): string {
  const baseDir = getClaudeTempDir()
  const sanitized = sanitizePath(getOriginalCwd())
  return (
    join(baseDir, boundProjectTempSegmentForWindows(sanitized, baseDir)) + sep
  )
}

/**
 * 2.1.323 #2015 (SEA `EVn` @284917200):
 * Recognize files inside THIS session's own background command / agent task
 * output directory (`<claudeTempDir>/<any-project-slug>/<currentSessionId>/tasks/<file>`)
 * even after `EnterWorktree` changes `originalCwd` (which changes
 * `getProjectTempDir()`). Prevents spurious permission prompts when Claude
 * reads the output of a background command or agent started before entering a
 * worktree, without opening access to other sessions' task outputs.
 */
export function isCurrentSessionTaskOutputPath(
  filePath: string,
  sessionId: string = getSessionId(),
): boolean {
  if (!sessionId) return false
  const tempRoot = normalize(getClaudeTempDir()).replace(/[\\/]+$/, '')
  const fs = getFsImplementation()
  let canonicalTempRoot = tempRoot
  try {
    canonicalTempRoot = fs.realpathSync(tempRoot).replace(/[\\/]+$/, '')
  } catch {
    // If tempRoot does not exist yet (e.g. /tmp/claude-501 on macOS where /tmp -> /private/tmp),
    // canonicalize its deepest existing ancestor so both spellings remain valid roots.
    const tail: string[] = []
    let cur = tempRoot
    while (cur !== dirname(cur)) {
      tail.unshift(basename(cur))
      cur = dirname(cur)
      try {
        canonicalTempRoot = join(fs.realpathSync(cur), ...tail).replace(
          /[\\/]+$/,
          '',
        )
        break
      } catch {
        // continue walking up until an existing ancestor is found
      }
    }
  }
  const caseInsensitive =
    getPlatform() === 'windows' || getPlatform() === 'macos'
  const normCmp = (p: string): string => (caseInsensitive ? p.toLowerCase() : p)
  const validRoots = new Set([normCmp(tempRoot), normCmp(canonicalTempRoot)])

  // Require EVERY path spelling (original, intermediate symlink targets, and final realpath)
  // to stay inside this session's own `tasks/` directory so a symlink inside `tasks/`
  // cannot bypass Read permissions to access arbitrary files outside it.
  const candidates = getPathsForPermissionCheck(filePath)
  if (candidates.length === 0) return false
  return candidates.every(candidate => {
    const dir = dirname(normalize(candidate))
    if (normCmp(basename(dir)) !== 'tasks') return false
    const sessionDir = dirname(dir)
    if (basename(sessionDir) !== sessionId) return false
    const projectDir = dirname(sessionDir)
    const rootDir = dirname(projectDir).replace(/[\\/]+$/, '')
    return validRoots.has(normCmp(rootDir))
  })
}

/**
 * Returns the scratchpad directory path for the current (or given) session.
 * Path format: /tmp/claude-{uid}/{sanitized-cwd}/{sessionId}/scratchpad/
 */
export function getScratchpadDir(sessionId: string = getSessionId()): string {
  const scratchpadDirBySessionId = getScratchpadDirBySessionId()
  const cacheKey = `${sessionId}\0${getOriginalCwd()}`
  const cached = scratchpadDirBySessionId.get(cacheKey)
  if (cached !== undefined) {
    return cached
  }
  const baseTempDir = getClaudeTempDir()
  const sanitizedCwd = boundProjectTempSegmentForWindows(
    sanitizePath(getOriginalCwd()),
    baseTempDir,
  )
  const rosyMittenFlag = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_rosy_mitten',
    'off',
  )
  const shortScratchpadMode = resolveRosyMittenMode(rosyMittenFlag)
  const dir = resolveResumedScratchpadDir({
    baseTempDir,
    sanitizedCwd,
    sessionId,
    shortScratchpadMode,
  })
  scratchpadDirBySessionId.set(cacheKey, dir)
  return dir
}

/**
 * Ensures the scratchpad directory exists for the current session.
 * Creates the directory with secure permissions (0o700) if it doesn't exist.
 * Returns the path to the scratchpad directory.
 * @throws If scratchpad feature is not enabled
 */
export async function ensureScratchpadDir(): Promise<string> {
  if (!isScratchpadEnabled()) {
    throw new Error('Scratchpad directory feature is not enabled')
  }

  const fs = getFsImplementation()
  const scratchpadDir = getScratchpadDir()

  // Create directory recursively with secure permissions (owner-only access)
  // FsOperations.mkdir handles recursive: true internally and is a no-op if dir exists
  await fs.mkdir(scratchpadDir, { mode: 0o700 })

  return scratchpadDir
}

// Check if file is within the scratchpad directory
function isScratchpadPath(absolutePath: string): boolean {
  if (!isScratchpadEnabled()) {
    return false
  }
  const scratchpadDir = getScratchpadDir()
  // SECURITY: Normalize the path to resolve .. segments before checking
  // This prevents path traversal bypasses like:
  //   echo "malicious" > /tmp/claude-0/proj/session/scratchpad/../../../etc/passwd
  // Without normalization, the path would pass the startsWith check but write to /etc/passwd
  const normalizedPath = normalize(absolutePath)
  return (
    normalizedPath === scratchpadDir ||
    normalizedPath.startsWith(scratchpadDir + sep)
  )
}

/**
 * Official densable: collapse FileEdit/FileWrite result UI for files under the
 * session scratchpad (not the directory itself). When disabled / path outside
 * scratchpad → false. Used as `collapsed` on FileEditToolUpdatedMessage.
 */
export function isScratchpadFile(absolutePath: string): boolean {
  if (!isScratchpadEnabled()) {
    return false
  }
  const scratchpadDir = getScratchpadDir()
  const normalizedPath = normalize(absolutePath)
  return normalizedPath.startsWith(scratchpadDir + sep)
}

/**
 * SEA `Qye(e, h, CZ)`: check whether any relative path segment after `prefix`
 * names a dangerous directory or (at the leaf) a dangerous file.
 */
function hasDangerousSegmentAfterPrefix(
  filePath: string,
  prefix: string,
): boolean {
  const segments = filePath.slice(prefix.length).split(sep)
  const lastIdx = segments.length - 1
  for (let i = 0; i < segments.length; i++) {
    const seg = normalizeCaseForComparison(segments[i] ?? '')
    if (
      (DANGEROUS_DIRECTORIES as readonly string[]).some(
        d => normalizeCaseForComparison(d) === seg,
      )
    ) {
      return true
    }
    if (
      i === lastIdx &&
      (DANGEROUS_FILES as readonly string[]).some(
        f => normalizeCaseForComparison(f) === seg,
      )
    ) {
      return true
    }
  }
  return false
}

/**
 * SEA `kc(e)` (#51): allow reading files under `$CLAUDE_JOB_DIR/tmp/` for
 * background (`CLAUDE_CODE_SESSION_KIND === 'bg'`) sessions, provided
 * `CLAUDE_JOB_DIR` sits under `~/.claude/jobs/` and no dangerous subpath
 * segments appear under `tmp/`.
 */
export function isBgJobTmpPath(absolutePath: string): boolean {
  if (process.env.CLAUDE_CODE_SESSION_KIND !== 'bg') return false
  const jobDir = process.env.CLAUDE_JOB_DIR
  if (!jobDir) return false

  const jobsRoot = join(getClaudeConfigHomeDir(), 'jobs')
  const jobDirForms = getPathsForPermissionCheck(jobDir).map(normalize)
  const jobsRootForms = getPathsForPermissionCheck(jobsRoot).map(normalize)
  const isUnderJobsRoot = jobDirForms.every(jd =>
    jobsRootForms.some(jr =>
      normalizeCaseForComparison(jd).startsWith(
        normalizeCaseForComparison(jr + sep),
      ),
    ),
  )
  if (!isUnderJobsRoot) return false

  const normalizedTarget = normalize(absolutePath)
  const normalizedTargetCmp = normalizeCaseForComparison(normalizedTarget)
  for (const jd of jobDirForms) {
    const tmpPrefix = jd + sep + 'tmp' + sep
    if (normalizedTargetCmp.startsWith(normalizeCaseForComparison(tmpPrefix))) {
      return !hasDangerousSegmentAfterPrefix(normalizedTarget, tmpPrefix)
    }
  }
  return false
}

/**
 * Check if a path is an internal path that can be edited without permission.
 * Returns a PermissionResult - either 'allow' if matched, or 'passthrough' to continue checking.
 */
export function checkEditableInternalPath(
  absolutePath: string,
  input: { [key: string]: unknown },
  restricted?: boolean,
): PermissionResult {
  // SECURITY: Normalize path to prevent traversal bypasses via .. segments
  // This is defense-in-depth; individual helper functions also normalize
  const normalizedPath = normalize(absolutePath)

  const pausedWrite = denyIfAutoMemoryPaused(normalizedPath, 'write')
  if (pausedWrite) {
    return pausedWrite
  }

  // Plan files for current session
  if (isSessionPlanFile(normalizedPath)) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Plan files for current session are allowed for writing',
      },
    }
  }

  // Scratchpad directory for current session
  if (isScratchpadPath(normalizedPath)) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Scratchpad files for current session are allowed for writing',
      },
    }
  }

  // Agent memory directory (for self-improving agents)
  // official uqe: `if(!o?.restricted&&u.endsWith(".md")&&RPe(u))`
  if (!restricted && isAgentMemoryPath(normalizedPath)) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Agent memory files are allowed for writing',
      },
    }
  }

  // Memdir directory (persistent memory for cross-session learning)
  // This pre-safety-check carve-out exists because the default path is under
  // ~/.claude/, which is in DANGEROUS_DIRECTORIES. The CLAUDE_COWORK_MEMORY_PATH_OVERRIDE
  // override is an arbitrary caller-designated directory with no such conflict,
  // so it gets NO special permission treatment here — writes go through normal
  // permission flow (step 5 → ask). SDK callers who want silent memory should
  // pass an allow rule for the override path.
  if (
    !restricted &&
    !hasAutoMemPathOverride() &&
    isAutoMemoryEnabled() &&
    isAutoMemPath(normalizedPath)
  ) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'auto memory files are allowed for writing',
      },
    }
  }

  // .claude/launch.json — desktop preview config (dev server command + port).
  // The desktop's preview_start MCP tool instructs Claude to create/update
  // this file as part of the preview workflow. Without this carve-out the
  // .claude/ DANGEROUS_DIRECTORIES check prompts for it, which in SDK mode
  // cascades: user clicks "Always allow" → setMode:acceptEdits suggestion
  // applied → silent downgrade from auto mode. Matches the project-level
  // .claude/ only (not ~/.claude/) since launch.json is per-project.
  if (
    !restricted &&
    normalizeCaseForComparison(normalizedPath) ===
      normalizeCaseForComparison(
        join(getOriginalCwd(), '.claude', 'launch.json'),
      )
  ) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Preview launch config is allowed for writing',
      },
    }
  }

  return { behavior: 'passthrough', message: '' }
}

/**
 * Official 2.1.331 `sg()` / `pOe()` + `AOo()` — map a resolved spelling back
 * through trusted OS symlink equivalences (e.g. macOS `/private/tmp` <-> `/tmp`,
 * `/private/var` <-> `/var`) and known internal harness roots so legitimate
 * non-escaped files under macOS `/var/folders/...` still pass all-spellings
 * verification while any symlink pointing outside internal roots fails closed.
 */
function getTrustedSystemSymlinkPairs(): ReadonlyArray<
  readonly [string, string]
> {
  if (getPlatform() !== 'macos') {
    return []
  }
  const pairs: Array<readonly [string, string]> = []
  for (const [canon, alias] of [
    ['/private/tmp', '/tmp'],
    ['/private/var', '/var'],
    ['/private/etc', '/etc'],
  ] as const) {
    try {
      if (realpathSync(alias) === canon) {
        pairs.push([canon, alias])
      }
    } catch {
      // ignore
    }
  }
  return pairs
}

function rewriteInternalRootAliases(spelling: string): string[] {
  const candidates: string[] = []
  const add = (p: string): void => {
    if (p !== spelling && !candidates.includes(p)) {
      candidates.push(p)
    }
  }

  // Known harness roots: map resolved form back to lexical root (official `AOo`).
  const harnessRoots = [
    getClaudeConfigHomeDir(),
    getOriginalCwd(),
    getClaudeTempDir().replace(/[\\/]+$/, ''),
    getProjectTempDir().replace(/[\\/]+$/, ''),
    getToolResultsDir().replace(/[\\/]+$/, ''),
  ]
  for (const root of harnessRoots) {
    if (!root) continue
    for (const form of getPathsForPermissionCheck(root)) {
      if (form === root) continue
      if (spelling === form || spelling.startsWith(form + sep)) {
        add(root + spelling.slice(form.length))
      } else if (spelling === root || spelling.startsWith(root + sep)) {
        add(form + spelling.slice(root.length))
      }
    }
  }

  // Trusted macOS system symlink equivalences (official `pOe`).
  for (const [canon, alias] of getTrustedSystemSymlinkPairs()) {
    if (spelling === canon || spelling.startsWith(canon + sep)) {
      add(alias + spelling.slice(canon.length))
    } else if (spelling === alias || spelling.startsWith(alias + sep)) {
      add(canon + spelling.slice(alias.length))
    }
  }

  return candidates
}

/**
 * Official 2.1.331 `Bc` (@310486750) — evaluate `checkOne` across EVERY candidate
 * spelling (unresolved path + symlink hops + resolved realpath).
 * Any `'deny'` short-circuits immediately; EVERY spelling must return `'allow'`
 * (either directly or via a trusted root alias) for the overall result to allow.
 */
function checkAllSpellingsForInternalPath(
  spellings: readonly string[],
  checkOne: (spelling: string) => PermissionResult,
): PermissionResult {
  let firstAllow: PermissionResult | undefined
  for (const spelling of spellings) {
    let result = checkOne(spelling)
    if (result.behavior === 'passthrough') {
      for (const alias of rewriteInternalRootAliases(spelling)) {
        const aliasResult = checkOne(alias)
        if (aliasResult.behavior === 'deny') {
          return aliasResult
        }
        if (aliasResult.behavior === 'allow') {
          result = aliasResult
          break
        }
      }
    }
    if (result.behavior === 'deny') {
      return result
    }
    if (result.behavior !== 'allow') {
      return { behavior: 'passthrough', message: '' }
    }
    firstAllow ??= result
  }
  return firstAllow ?? { behavior: 'passthrough', message: '' }
}

/**
 * Check if a path is an internal path that can be read without permission.
 * Returns a PermissionResult - either 'allow' if matched, or 'passthrough' to continue checking.
 *
 * Official 2.1.331 `w6e` (@310489333) + `Bc` (@310486750): requires EVERY
 * candidate spelling (`precomputedPathsToCheck`, or `getPathsForPermissionCheck(absolutePath)`
 * covering unresolved + symlink-resolved paths) to satisfy the internal path check,
 * so a symlink inside `getProjectTempDir()` (or any other internal dir) pointing
 * to an external file like `~/.ssh/id_rsa` is NEVER auto-allowed.
 */
export function checkReadableInternalPath(
  absolutePath: string,
  input: { [key: string]: unknown },
  restricted?: boolean,
  fence?: { blockOutsideReads?: boolean; readBlockFence?: boolean },
  precomputedPathsToCheck?: readonly string[],
): PermissionResult {
  const spellings =
    precomputedPathsToCheck && precomputedPathsToCheck.length > 0
      ? precomputedPathsToCheck
      : getPathsForPermissionCheck(absolutePath)
  return checkAllSpellingsForInternalPath(spellings, spelling =>
    checkReadableInternalPathSingle(spelling, input, restricted, fence),
  )
}

function checkReadableInternalPathSingle(
  absolutePath: string,
  input: { [key: string]: unknown },
  restricted?: boolean,
  fence?: { blockOutsideReads?: boolean; readBlockFence?: boolean },
): PermissionResult {
  // SECURITY: Normalize path to prevent traversal bypasses via .. segments
  // This is defense-in-depth; individual helper functions also normalize
  const normalizedPath = normalize(absolutePath)

  const pausedRead = denyIfAutoMemoryPaused(normalizedPath, 'read')
  if (pausedRead) {
    return pausedRead
  }
  // densable ute @179667744: T = restricted || blockOutsideReads gates
  // agent-mem / tasks / teams. readBlockFence && !restricted carves user
  // CLAUDE.md + skills/plugins/rules/agents/commands.
  const remoteOrRestricted = restricted === true
  const tGate = remoteOrRestricted || fence?.blockOutsideReads === true

  // Session memory directory
  if (isSessionMemoryPath(normalizedPath)) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Session memory files are allowed for reading',
      },
    }
  }

  // Project directory (for reading past session memories)
  // Path format: ~/.claude/projects/{sanitized-cwd}/...
  // official lV: `if(!o?.restricted&&fl(u))`
  if (!restricted && isProjectDirPath(normalizedPath)) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Project directory files are allowed for reading',
      },
    }
  }

  // Plan files for current session
  if (isSessionPlanFile(normalizedPath)) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Plan files for current session are allowed for reading',
      },
    }
  }

  // Tool results directory (persisted large outputs)
  // Use path separator suffix to prevent path traversal (e.g., tool-results-evil/)
  const toolResultsDir = getToolResultsDir()
  const toolResultsDirWithSep = toolResultsDir.endsWith(sep)
    ? toolResultsDir
    : toolResultsDir + sep
  if (
    normalizedPath === toolResultsDir ||
    normalizedPath.startsWith(toolResultsDirWithSep)
  ) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Tool result files are allowed for reading',
      },
    }
  }

  // Scratchpad directory for current session
  if (isScratchpadPath(normalizedPath)) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Scratchpad files for current session are allowed for reading',
      },
    }
  }

  // Job tmp/ subtree for current bg session (SEA #51 kc)
  if (isBgJobTmpPath(normalizedPath)) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason:
          'Job tmp/ subtree for current bg session is allowed for reading',
      },
    }
  }

  // Project temp directory (/tmp/claude/{sanitized-cwd}/)
  // Intentionally allows reading files from all sessions in this project, not just the current session.
  // This enables cross-session file access within the same project's temp space.
  // 2.1.323 #2015: Also allow this session's own task output files created
  // before entering a worktree (when `originalCwd` / `getProjectTempDir()` changed).
  const projectTempDir = getProjectTempDir()
  if (
    normalizedPath.startsWith(projectTempDir) ||
    isCurrentSessionTaskOutputPath(normalizedPath)
  ) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Project temp directory files are allowed for reading',
      },
    }
  }

  // Agent memory directory (for self-improving agents)
  // gold ute: if (!T && tct(g))
  if (!tGate && isAgentMemoryPath(normalizedPath)) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Agent memory files are allowed for reading',
      },
    }
  }

  // Memdir directory (persistent memory for cross-session learning)
  // gold: if (!R && UV(g) && !(blockOutsideReads && TDt())) — TDt invent-ban
  if (!remoteOrRestricted && isAutoMemPath(normalizedPath)) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'auto memory files are allowed for reading',
      },
    }
  }

  // Tasks directory (~/.claude/tasks/) for swarm task coordination
  const tasksDir = join(getClaudeConfigHomeDir(), 'tasks') + sep
  if (
    !tGate &&
    (normalizedPath === tasksDir.slice(0, -1) ||
      normalizedPath.startsWith(tasksDir))
  ) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Task files are allowed for reading',
      },
    }
  }

  // Teams directory (~/.claude/teams/) for swarm coordination
  const teamsReadDir = join(getClaudeConfigHomeDir(), 'teams') + sep
  if (
    !tGate &&
    (normalizedPath === teamsReadDir.slice(0, -1) ||
      normalizedPath.startsWith(teamsReadDir))
  ) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Team files are allowed for reading',
      },
    }
  }

  // Official 2.1.346 (#629): allow reading from user skill/agent/command/plugin
  // folders and active `--plugin-dir` roots without asking for edit/read
  // permission (symlinks escaping these roots are still rejected by
  // `checkAllSpellingsForInternalPath`).
  if (!remoteOrRestricted) {
    const home = getClaudeConfigHomeDir()
    const normalizedCmp = normalizeCaseForComparison(normalizedPath)
    for (const dir of ['skills', 'agents', 'commands'] as const) {
      const baseDir = normalize(join(home, dir))
      const baseCmp = normalizeCaseForComparison(baseDir)
      if (
        normalizedCmp === baseCmp ||
        normalizedCmp.startsWith(baseCmp + sep)
      ) {
        return {
          behavior: 'allow',
          updatedInput: input,
          decisionReason: {
            type: 'other',
            reason: `User ${dir} files are allowed for reading`,
          },
        }
      }
    }
    const inlinePluginDirs = [...getInlinePlugins(), ...getInlinePluginsNoMcp()]
    for (const rawPluginDir of inlinePluginDirs) {
      if (!rawPluginDir) continue
      const pluginDir = normalize(resolve(rawPluginDir))
      const pluginCmp = normalizeCaseForComparison(pluginDir)
      if (
        normalizedCmp === pluginCmp ||
        normalizedCmp.startsWith(pluginCmp + sep)
      ) {
        return {
          behavior: 'allow',
          updatedInput: input,
          decisionReason: {
            type: 'other',
            reason: 'Session --plugin-dir files are allowed for reading',
          },
        }
      }
    }
  }

  if (fence?.readBlockFence === true && !remoteOrRestricted) {
    const home = getClaudeConfigHomeDir()
    if (normalizedPath === join(home, 'CLAUDE.md')) {
      return {
        behavior: 'allow',
        updatedInput: input,
        decisionReason: {
          type: 'other',
          reason: 'The user memory file is allowed for reading',
        },
      }
    }
    for (const dir of [
      'skills',
      'plugins',
      'rules',
      'agents',
      'commands',
    ] as const) {
      const base = join(home, dir) + sep
      if (
        normalizedPath === base.slice(0, -1) ||
        normalizedPath.startsWith(base)
      ) {
        return {
          behavior: 'allow',
          updatedInput: input,
          decisionReason: {
            type: 'other',
            reason: `User ${dir} files are allowed for reading`,
          },
        }
      }
    }
  }

  // Bundled skill reference files extracted on first invocation.
  // SECURITY: See getBundledSkillsRoot() — the per-process nonce in the path
  // is the load-bearing defense; uid/VERSION alone are public knowledge and
  // squattable. We always write-before-read on invocation, so content under
  // this subtree is harness-controlled.
  const bundledSkillsRoot = getBundledSkillsRoot() + sep
  if (normalizedPath.startsWith(bundledSkillsRoot)) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'Bundled skill reference files are allowed for reading',
      },
    }
  }

  return { behavior: 'passthrough', message: '' }
}

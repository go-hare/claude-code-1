import { statSync } from 'fs'
import { dirname, posix } from 'path'
import { getOriginalCwd } from '../../../bootstrap/state.js'
import type { ToolPermissionContext } from '../../../Tool.js'
import { getPathsForPermissionCheck } from '../../fsOperations.js'
import {
  containsPathTraversal,
  expandPath,
  getDirectoryForPath,
} from '../../path.js'
import { getPlatform } from '../../platform.js'
import { restrictedFileToolOutsideMessage } from '../../restricted.js'
import { isEvalConfined } from '../evalConfined.js'
import {
  blockedOutsideReadFileToolMessage,
  contextBlocksOutsideReads,
  OUTSIDE_READS_BLOCKED_REASON,
  settingsHaveBlockReadsOutsideWorkingDirectories,
} from '../outsideReads.js'
import type {
  PermissionAskDecision,
  PermissionDenyDecision,
  PermissionResult,
} from '../PermissionResult.js'
import { createReadRuleSuggestion } from '../PermissionUpdate.js'
import type { PermissionUpdate } from '../PermissionUpdateSchema.js'
import { isUncOrNtPath } from '../trustedNetworkDirectories.js'
import { createHostMemoized, getFilesystemHostState } from './hostState.js'
import { normalizeCaseForComparison, relativePath } from './pathHelpers.js'

/** densable `Aw` — originalCwd + every additional working directory. */
export function allWorkingDirectories(
  context: ToolPermissionContext,
): Set<string> {
  return new Set([
    getOriginalCwd(),
    ...context.additionalWorkingDirectories.keys(),
  ])
}

/**
 * densable `Aln` @179641351 — originalCwd + additional dirs **except**
 * `source==="projectSettings"`. The outside-read fence uses this set so a
 * repo `.claude/settings.json` additionalDirectories grant cannot keep
 * `Read /secrets` allowed while `blockReadsOutsideWorkingDirectories` is on.
 */
export function workingDirectoriesForOutsideReadFence(
  context: ToolPermissionContext,
): Set<string> {
  return new Set([
    getOriginalCwd(),
    ...Array.from(context.additionalWorkingDirectories.values())
      .filter(dir => dir.source !== 'projectSettings')
      .map(dir => dir.path),
  ])
}

// Working directories are session-stable; memoize their resolved forms per-host to
// avoid repeated existsSync/lstatSync/realpathSync syscalls on every
// permission check. Keyed by path string — getPathsForPermissionCheck is
// deterministic for existing directories within a session.
// Exported for test/preload.ts cache clearing (shard-isolation).
export const getResolvedWorkingDirPaths = createHostMemoized<
  [string],
  string[],
  string
>(
  () => getFilesystemHostState().resolvedWorkingDirPathsCache,
  getPathsForPermissionCheck,
)

/**
 * Official resolvedWorkingDirPaths / workingDirPathsHeldAsNamed (#1496):
 * paths registered by register_repo_root / EnterWorktree are held as named
 * (un-expanded) working dir paths. Backed by per-host `HostSlot` proxies.
 */
export const workingDirPathsHeldAsNamed: Set<string> = new Proxy(
  new Set<string>(),
  {
    get(_target, prop) {
      const actual = getFilesystemHostState().workingDirPathsHeldAsNamed
      const value = Reflect.get(actual, prop, actual)
      return typeof value === 'function' ? value.bind(actual) : value
    },
  },
)

export const resolvedWorkingDirPaths: Map<string, string[]> = new Proxy(
  new Map<string, string[]>(),
  {
    get(_target, prop) {
      const actual = getFilesystemHostState().resolvedWorkingDirPaths
      const value = Reflect.get(actual, prop, actual)
      return typeof value === 'function' ? value.bind(actual) : value
    },
  },
)

export function holdWorkingDirPathAsNamed(path: string): void {
  const hostState = getFilesystemHostState()
  hostState.resolvedWorkingDirPaths.set(path, [path])
  hostState.workingDirPathsHeldAsNamed.add(path)
}

export function isWorkingDirPathHeldAsNamed(path: string): boolean {
  return getFilesystemHostState().workingDirPathsHeldAsNamed.has(path)
}

/**
 * Official #1596: compare directory identity via statSync(..., { bigint: true })
 * using `${dev}:${ino}` (rejecting zero/sentinel ino).
 */
export function getFolderIdentityKey(dirPath: string): string | null {
  try {
    const st = statSync(dirPath, { bigint: true, throwIfNoEntry: false })
    if (!st || !st.isDirectory() || st.ino === 0n) return null
    return `${st.dev}:${st.ino}`
  } catch {
    return null
  }
}

export function isSameFolderIdentity(a: string, b: string): boolean {
  const idA = getFolderIdentityKey(a)
  if (idA === null) return false
  const idB = getFolderIdentityKey(b)
  return idB !== null && idA === idB
}

/**
 * densable `lke` — plugin-eval child (`CLAUDE_CODE_EVAL_CONFINED`) keeps
 * `originalCwd` (`we()`) as the sandbox spelling and does not realpath it.
 * Other working dirs still resolve.
 */
export function workingDirPathsForPermission(path: string): string[] {
  if (isWorkingDirPathHeldAsNamed(path)) {
    return [path]
  }
  if (isEvalConfined() && path === getOriginalCwd()) {
    return [path]
  }
  return (
    getFilesystemHostState().resolvedWorkingDirPaths.get(path) ??
    getResolvedWorkingDirPaths(path)
  )
}

export function pathInWorkingDirectorySet(
  path: string,
  directories: Set<string>,
  precomputedPathsToCheck?: readonly string[],
): boolean {
  const pathsToCheck =
    precomputedPathsToCheck ?? getPathsForPermissionCheck(path)
  const workingEntries = Array.from(directories).flatMap(wp => {
    const heldAsNamed = isWorkingDirPathHeldAsNamed(wp)
    return workingDirPathsForPermission(wp).map(workingPath => ({
      workingPath,
      heldAsNamed,
    }))
  })
  return pathsToCheck.every(pathToCheck =>
    workingEntries.some(({ workingPath, heldAsNamed }) =>
      pathInWorkingPath(pathToCheck, workingPath, {
        caseFold: false,
        uncShapeParity: true,
        heldAsNamed,
      }),
    ),
  )
}

export type SymlinkCarry = {
  landing: string
  landingOutside: boolean
  spellingInside: boolean
  carriedOut: boolean
}

/**
 * densable `dKe` @179664143 — landing differs from requested; carriedOut
 * when the spelling is inside the working-dir set and the landing is not.
 */
export function symlinkCarryForWorkingDirectorySet(
  path: string,
  directories: Set<string>,
  precomputedPathsToCheck?: readonly string[],
): SymlinkCarry | null {
  const requested = expandPath(path)
  const spellings = precomputedPathsToCheck ?? getPathsForPermissionCheck(path)
  const landing = spellings
    .map(spelling => expandPath(spelling))
    .find(spelling => spelling !== requested)
  if (landing === undefined) return null
  const spellingInside = pathInWorkingDirectorySet(requested, directories, [
    requested,
  ])
  const landingOutside = !pathInWorkingDirectorySet(landing, directories, [
    landing,
  ])
  return {
    landing,
    landingOutside,
    spellingInside,
    carriedOut: spellingInside && landingOutside,
  }
}

/** densable `Tl` + `Tln` */
export function symlinkCarrySentence(
  requested: string,
  carry: SymlinkCarry,
): string {
  return `${requested} resolves through a symlink to ${carry.landing}${
    carry.landingOutside
      ? ', which is outside the allowed working directories'
      : ''
  }`
}

const PATH_OUTSIDE_WORKING_DIR_REASON =
  'Path is outside allowed working directories'

/**
 * densable `xl` @179664800 — default ask. Carried-out write is a
 * non-classifier safetyCheck; carried-out read stays workingDir.
 */
export function defaultPathAccessAsk(
  verb: 'read from' | 'write to',
  path: string,
  context: ToolPermissionContext,
  pathsToCheck: readonly string[],
  suggestions: PermissionUpdate[],
): PermissionAskDecision {
  const base = `Claude requested permissions to ${verb} ${path}, but you haven't granted it yet.`
  const carry = symlinkCarryForWorkingDirectorySet(
    path,
    allWorkingDirectories(context),
    pathsToCheck,
  )
  if (carry === null || !carry.carriedOut) {
    return {
      behavior: 'ask',
      message: base,
      suggestions,
      decisionReason: {
        type: 'workingDir',
        reason: PATH_OUTSIDE_WORKING_DIR_REASON,
      },
    }
  }
  const sentence = symlinkCarrySentence(path, carry)
  if (verb === 'write to') {
    return {
      behavior: 'ask',
      message: `${base} ${sentence}.`,
      suggestions,
      blockedPath: carry.landing,
      decisionReason: {
        type: 'safetyCheck',
        reason: sentence,
        classifierApprovable: false,
      },
    }
  }
  return {
    behavior: 'ask',
    message: `${base} ${sentence}.`,
    suggestions,
    blockedPath: carry.landing,
    decisionReason: {
      type: 'workingDir',
      reason: sentence,
    },
  }
}

export function pathInAllowedWorkingPath(
  path: string,
  toolPermissionContext: ToolPermissionContext,
  precomputedPathsToCheck?: readonly string[],
): boolean {
  return pathInWorkingDirectorySet(
    path,
    allWorkingDirectories(toolPermissionContext),
    precomputedPathsToCheck,
  )
}

/** densable `Vy(..., Aln)` — membership for the outside-read fence. */
export function pathInOutsideReadFenceWorkingPath(
  path: string,
  toolPermissionContext: ToolPermissionContext,
  precomputedPathsToCheck?: readonly string[],
): boolean {
  return pathInWorkingDirectorySet(
    path,
    workingDirectoriesForOutsideReadFence(toolPermissionContext),
    precomputedPathsToCheck,
  )
}

/**
 * Official 2.1.319 #1796 (`Ic` / `LYe` / `EIe`):
 * On macOS and Windows, when a requested path is rejected as outside the
 * working directories (and did not land outside through a symlink), detect if
 * only its letter case differs from a path inside the working directories so
 * the refusal message can name that spelling: `(letter case counts: <H> is inside)`.
 */
export function findCaseOnlyWorkingDirMatch(
  requestedPath: string,
  directories: ReadonlySet<string>,
  opts?: {
    landingOutside?: boolean
    platform?: string
  },
): string | undefined {
  const platform = opts?.platform ?? getPlatform()
  if (
    opts?.landingOutside ||
    (platform !== 'macos' && platform !== 'windows')
  ) {
    return undefined
  }
  const normalizeForCaseMatch = (p: string): string => {
    if (platform === 'windows' && /^[A-Za-z]:[\\/]/.test(p)) {
      return p.replace(/\\/g, '/').replace(/\/+$/, '')
    }
    return expandPath(p).replace(/\\/g, '/')
  }
  const normalizedRequested = normalizeForCaseMatch(requestedPath)
  const requestedParts = normalizedRequested.split(/\/+/).filter(Boolean)
  const requestedLower = normalizedRequested.toLowerCase()
  for (const dir of directories) {
    for (const dirSpelling of workingDirPathsForPermission(dir)) {
      const normalizedDir = normalizeForCaseMatch(dirSpelling)
      const dirParts = normalizedDir.split(/\/+/).filter(Boolean)
      const tail = requestedParts.slice(dirParts.length)
      const candidate =
        tail.length === 0
          ? normalizedDir
          : `${normalizedDir.replace(/\/+$/, '')}/${tail.join('/')}`
      if (
        candidate !== normalizedRequested &&
        candidate.toLowerCase() === requestedLower
      ) {
        return platform === 'windows'
          ? candidate.replace(/\//g, '\\')
          : candidate
      }
    }
  }
  return undefined
}

export function formatCaseOnlyHint(
  requestedPath: string,
  directories: ReadonlySet<string>,
  carry: SymlinkCarry | null,
): string {
  const caseMatch = findCaseOnlyWorkingDirMatch(requestedPath, directories, {
    landingOutside: carry?.landingOutside,
  })
  return caseMatch === undefined
    ? ''
    : ` (letter case counts: ${caseMatch} is inside)`
}

/**
 * official vi @181746129:
 * `if(!r.restricted)return null;if(mb(e,r,t)||o().behavior==="allow")return null;
 *  return{behavior:"deny",message:`${e} is outside ${u}; --restricted confines the file tools to the working directory.`}`
 */
export function denyRestrictedFileToolOutsideCwd(
  path: string,
  context: ToolPermissionContext,
  precomputedPathsToCheck?: readonly string[],
  internalAllow?: () => PermissionResult,
): PermissionDenyDecision | null {
  if (!context.restricted) return null
  if (pathInAllowedWorkingPath(path, context, precomputedPathsToCheck)) {
    return null
  }
  if (internalAllow?.().behavior === 'allow') return null
  const dirs = allWorkingDirectories(context)
  const carry = symlinkCarryForWorkingDirectorySet(
    path,
    dirs,
    precomputedPathsToCheck,
  )
  const caseHint = formatCaseOnlyHint(path, dirs, carry)
  const baseMessage = restrictedFileToolOutsideMessage(path, dirs)
  const message =
    caseHint && baseMessage.includes('; ')
      ? baseMessage.replace('; ', `${caseHint}; `)
      : `${baseMessage}${caseHint}`
  return {
    behavior: 'deny',
    message,
    decisionReason: {
      type: 'other',
      reason: '--restricted confines the file tools to the working directory.',
    },
    blockedPath: carry?.carriedOut ? carry.landing : path,
  }
}

/** official cke / file-tool deny when permissions.blockReadsOutsideWorkingDirectories */
export function denyBlockedOutsideReadsForFileTool(
  path: string,
  context: ToolPermissionContext,
  precomputedPathsToCheck?: readonly string[],
  internalAllow?: () => PermissionResult,
): PermissionDenyDecision | PermissionAskDecision | null {
  if (!contextBlocksOutsideReads(context)) return null
  if (
    pathInOutsideReadFenceWorkingPath(path, context, precomputedPathsToCheck)
  ) {
    return null
  }
  if (internalAllow?.().behavior === 'allow') return null
  const readFenceDirs = workingDirectoriesForOutsideReadFence(context)
  const carry = symlinkCarryForWorkingDirectorySet(
    path,
    readFenceDirs,
    precomputedPathsToCheck,
  )
  const caseHint = formatCaseOnlyHint(path, readFenceDirs, carry)
  const baseReadMsg = blockedOutsideReadFileToolMessage(path)
  const readMessage =
    caseHint && baseReadMsg.includes('; ')
      ? baseReadMsg.replace('; ', `${caseHint}; `)
      : `${baseReadMsg}${caseHint}`
  const deny: PermissionDenyDecision = {
    behavior: 'deny',
    message: readMessage,
    decisionReason: {
      type: 'safetyCheck',
      reason: OUTSIDE_READS_BLOCKED_REASON,
      classifierApprovable: false,
    },
    blockedPath: carry?.carriedOut ? carry.landing : path,
  }
  // densable @179659900: served && !restricted && deny && !qWn() → ask +
  // circuitBreaker:"outsideReadsBlocked". Gold qWn = fu().some(permissions
  // .blockReadsOutsideWorkingDirectories===true) = tke host
  // settingsHaveBlockReadsOutsideWorkingDirectories().
  if (
    context.servedCall === true &&
    !context.restricted &&
    !settingsHaveBlockReadsOutsideWorkingDirectories()
  ) {
    return {
      behavior: 'ask',
      message: deny.message,
      decisionReason: {
        type: 'safetyCheck',
        reason: OUTSIDE_READS_BLOCKED_REASON,
        classifierApprovable: false,
        circuitBreaker: 'outsideReadsBlocked',
      },
      blockedPath: deny.blockedPath,
    }
  }
  return deny
}

export function pathInWorkingPath(
  path: string,
  workingPath: string,
  opts?: {
    caseFold?: boolean
    uncShapeParity?: boolean
    skipPrivateAlias?: boolean
    heldAsNamed?: boolean
    folderIdentity?: boolean
  },
): boolean {
  const caseFold = opts?.caseFold ?? true
  const uncShapeParity = opts?.uncShapeParity ?? false
  const skipPrivateAlias = opts?.skipPrivateAlias ?? false
  const absolutePath = expandPath(path)
  const absoluteWorkingPath = expandPath(workingPath)

  // gold Tp uncShapeParity: original and expanded UNC/NT shapes must match
  // pairwise. Host: isUncOrNtPath (gold Ln).
  if (
    uncShapeParity &&
    (isUncOrNtPath(absolutePath) !== isUncOrNtPath(absoluteWorkingPath) ||
      isUncOrNtPath(path) !== isUncOrNtPath(workingPath))
  ) {
    return false
  }

  // Official 2.1.327 (#502, SEA `Tc`): on macOS (unless skipPrivateAlias is
  // set), normalize /private/var and /private/tmp aliases, respecting caseFold.
  const privateVarRe = caseFold ? /^\/private\/var\//i : /^\/private\/var\//
  const privateTmpRe = caseFold
    ? /^\/private\/tmp(\/|$)/i
    : /^\/private\/tmp(\/|$)/
  const normalizePrivateAlias = (p: string): string =>
    skipPrivateAlias
      ? p
      : p.replace(privateVarRe, '/var/').replace(privateTmpRe, '/tmp$1')
  const normalizedPath = normalizePrivateAlias(absolutePath)
  const normalizedWorkingPath = normalizePrivateAlias(absoluteWorkingPath)

  // gold Vy membership uses caseFold:false. Default remains fold for
  // add-dir / claudemd callers on case-insensitive volumes.
  const caseNormalizedPath = caseFold
    ? normalizeCaseForComparison(normalizedPath)
    : normalizedPath
  const caseNormalizedWorkingPath = caseFold
    ? normalizeCaseForComparison(normalizedWorkingPath)
    : normalizedWorkingPath

  // Use cross-platform relative path helper
  const relative = relativePath(caseNormalizedWorkingPath, caseNormalizedPath)

  // Same path
  if (relative === '') {
    return true
  }

  if (!containsPathTraversal(relative) && !posix.isAbsolute(relative)) {
    return true
  }

  // Official 2.1.327 (#502, SEA `Tc`): folder-identity (dev:ino) fallback is
  // off by default so bind mounts / alternate aliases outside the lexical
  // working directory ask for permission unless explicitly opted in.
  const heldAsNamed =
    opts?.heldAsNamed ?? isWorkingDirPathHeldAsNamed(workingPath)
  if (heldAsNamed || opts?.folderIdentity !== true) {
    return false
  }

  // Preserve strict caseFold:false rejection when the only difference is letter case.
  if (!caseFold) {
    const foldedRelative = relativePath(
      normalizeCaseForComparison(normalizedWorkingPath),
      normalizeCaseForComparison(normalizedPath),
    )
    if (
      foldedRelative === '' ||
      (!containsPathTraversal(foldedRelative) &&
        !posix.isAbsolute(foldedRelative))
    ) {
      return false
    }
  }

  // #1596: compare directory identity via statSync(..., { bigint: true }) `${dev}:${ino}`
  // so Windows junctions, subst drives, and 8.3 short paths pointing to the same
  // folder as workingPath are recognized as inside the working directory.
  if (isSameFolderIdentity(absolutePath, absoluteWorkingPath)) {
    return true
  }
  const workingDirId = getFolderIdentityKey(absoluteWorkingPath)
  if (workingDirId === null) {
    return false
  }
  let cur = dirname(absolutePath)
  for (let depth = 0; depth < 64; depth++) {
    if (getFolderIdentityKey(cur) === workingDirId) {
      return true
    }
    const parent = dirname(cur)
    if (parent === cur) {
      break
    }
    cur = parent
  }
  return false
}

export function generateSuggestions(
  filePath: string,
  operationType: 'read' | 'write' | 'create',
  toolPermissionContext: ToolPermissionContext,
  precomputedPathsToCheck?: readonly string[],
): PermissionUpdate[] {
  const isOutsideWorkingDir = !pathInAllowedWorkingPath(
    filePath,
    toolPermissionContext,
    precomputedPathsToCheck,
  )

  if (operationType === 'read' && isOutsideWorkingDir) {
    // For read operations outside working directories, add Read rules
    // IMPORTANT: Include both the symlink path and resolved path so subsequent checks pass
    const dirPath = getDirectoryForPath(filePath)
    const dirsToAdd = getPathsForPermissionCheck(dirPath)

    const suggestions = dirsToAdd
      .map(dir => createReadRuleSuggestion(dir, 'session'))
      .filter((s): s is PermissionUpdate => s !== undefined)

    return suggestions
  }

  // Only suggest setMode:acceptEdits when it would be an upgrade. In auto
  // mode the classifier already auto-approves edits; in bypassPermissions
  // everything is allowed; in acceptEdits it's a no-op. Suggesting it
  // anyway and having the SDK host apply it on "Always allow" silently
  // downgrades auto → acceptEdits, which then prompts for MCP/Bash.
  // densable Zlr: suppress setMode:acceptEdits when plan was entered from
  // elevated prePlanMode (auto/bypass/acceptEdits/dontAsk) — suggesting
  // acceptEdits would downgrade on "Always allow".
  const prePlanElevated =
    toolPermissionContext.mode === 'plan' &&
    (toolPermissionContext.prePlanMode === 'auto' ||
      toolPermissionContext.prePlanMode === 'bypassPermissions' ||
      toolPermissionContext.prePlanMode === 'acceptEdits' ||
      toolPermissionContext.prePlanMode === 'dontAsk')
  const shouldSuggestAcceptEdits =
    (toolPermissionContext.mode === 'default' ||
      toolPermissionContext.mode === 'plan') &&
    !prePlanElevated

  if (operationType === 'write' || operationType === 'create') {
    const updates: PermissionUpdate[] = shouldSuggestAcceptEdits
      ? [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]
      : []

    if (isOutsideWorkingDir) {
      // For write operations outside working directories, also add the directory
      // IMPORTANT: Include both the symlink path and resolved path so subsequent checks pass
      const dirPath = getDirectoryForPath(filePath)
      const dirsToAdd = getPathsForPermissionCheck(dirPath)

      updates.push({
        type: 'addDirectories',
        directories: dirsToAdd,
        destination: 'session',
      })
    }

    return updates
  }

  // For read operations inside working directories, just change mode
  return shouldSuggestAcceptEdits
    ? [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]
    : []
}

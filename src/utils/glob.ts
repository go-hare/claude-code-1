import { lstat } from 'fs/promises'
import { availableParallelism } from 'os'
import { basename, dirname, isAbsolute, join, sep } from 'path'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import type { ToolPermissionContext } from '../Tool.js'
import { isInterruptAbortReason } from './abortController.js'
import { isEnvTruthy } from './envUtils.js'
import { isENOENT } from './errors.js'
import { getFsImplementation } from './fsOperations.js'
import { takeApprovedFileToolPath } from './fileToolApprovedOpen.js'
import { isUncOrNtObjectPath } from './path.js'
import { getPlatform } from './platform.js'
import { getGlobExclusionsForPluginCache } from './plugins/orphanedPluginFilter.js'
import {
  getGlobTimeoutMs,
  RIPGREP_MAX_BUFFER_SIZE,
  ripGrep,
  RipgrepTimeoutError,
} from './ripgrep.js'
import {
  compileReadDenyRgGlobs,
  getMacosContainerExclusionGlobs,
  getRipgrepNoFollowAnyArgs,
  normalizeLeadingDotSlashGlob,
  openSearchRoot,
  type SearchRoot,
} from './searchRootGuard.js'

const GLOB_PARALLEL_STAT_BUFFER_SLACK = 131_072
const GLOB_PARALLEL_STAT_BATCH_SIZE = 1024
const GLOB_PARALLEL_MIN_CONCURRENCY = 4

export const GLOB_TIMED_OUT_NOTICE =
  'The search stopped before it finished, most likely at its time limit, so these results are incomplete: more matches may exist. Search a more specific path or pattern.'

/**
 * Official 2.1.332 `ojn` (#92): compute parallel stat worker count from CPU
 * parallelism and optional `UV_THREADPOOL_SIZE` / `GOMAXPROCS` caps.
 * 6 CPUs -> 6 - ceil(6/4) = 4 >= GLOB_PARALLEL_MIN_CONCURRENCY (4);
 * 5 CPUs -> 5 - ceil(5/4) = 3 < 4.
 */
export function computeGlobWorkerConcurrency(
  cpuCount = availableParallelism(),
  envCaps: readonly (string | undefined)[] = [
    process.env.UV_THREADPOOL_SIZE,
    process.env.GOMAXPROCS,
  ],
): number {
  const effective = Math.min(
    cpuCount,
    ...envCaps.map(v => Number(v) || Infinity),
  )
  return Math.max(1, effective - Math.ceil(effective / 4))
}

/**
 * Official 2.1.332 `ejn` (#92): enable parallel folder walk + parallel mtime
 * sorting on Windows machines with 6+ CPUs (concurrency >= 4) when searching a
 * local drive folder.
 */
export function shouldUseParallelWindowsGlobWalk(
  root: Pick<SearchRoot, 'isDirectory' | 'lexical' | 'canonical'>,
  concurrency = computeGlobWorkerConcurrency(),
  platform = getPlatform(),
): boolean {
  if (platform !== 'windows') return false
  if (!root.isDirectory || concurrency < GLOB_PARALLEL_MIN_CONCURRENCY) {
    return false
  }
  if (
    isUncOrNtObjectPath(root.lexical) ||
    isUncOrNtObjectPath(root.canonical)
  ) {
    return false
  }
  if (!/^[A-Za-z]:/.test(root.canonical)) {
    return false
  }
  try {
    if (
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_calm_jellyfish', true) ===
      false
    ) {
      return false
    }
  } catch {
    // GrowthBook optional
  }
  return true
}

function hitRipgrepOutputBufferCeiling(lines: readonly string[]): boolean {
  let bytes = 0
  for (const line of lines) {
    bytes += Buffer.byteLength(line) + 1
  }
  return bytes >= RIPGREP_MAX_BUFFER_SIZE - GLOB_PARALLEL_STAT_BUFFER_SLACK
}

function makeWalkOrderKey(p: string): string {
  return p.toUpperCase().replaceAll('\\', '\0').replaceAll('/', '\0')
}

async function isNonSymlinkAncestorDir(
  dirPath: string,
  rootPath: string,
  cache: Map<string, Promise<boolean>>,
  signal: AbortSignal,
): Promise<boolean> {
  if (dirPath.length <= rootPath.length) return true
  const existing = cache.get(dirPath)
  if (existing !== undefined) return existing
  const pending = isNonSymlinkAncestorDir(
    dirname(dirPath),
    rootPath,
    cache,
    signal,
  ).then(async parentOk => {
    if (!parentOk || signal.aborted) return false
    try {
      const st = await lstat(dirPath)
      return st.isDirectory() && !st.isSymbolicLink()
    } catch {
      return false
    }
  })
  cache.set(dirPath, pending)
  return pending
}

/**
 * Official 2.1.332 `djn` (#92): stat discovered files in parallel batches and
 * sort by `mtimeNs` ascending (oldest first, matching `rg --sort=modified`),
 * returning partial sorted results with `ranOutOfTime: true` if the time
 * budget expires.
 */
export async function sortPathsByMtimeParallel(
  paths: readonly string[],
  rootPath: string,
  timeoutMs: number,
  signal: AbortSignal,
  concurrency = computeGlobWorkerConcurrency(),
): Promise<{ paths: string[]; ranOutOfTime: boolean }> {
  if (signal.aborted) {
    throw signal.reason ?? new Error('The operation was aborted')
  }
  if (paths.length < 2) {
    return { paths: [...paths], ranOutOfTime: false }
  }
  const entries: Array<{
    path: string
    walkKey: string
    modified: bigint | null
  }> = paths
    .map(p => ({ path: p, walkKey: makeWalkOrderKey(p), modified: null }))
    .sort((a, b) =>
      a.walkKey < b.walkKey ? -1 : a.walkKey > b.walkKey ? 1 : 0,
    )

  const deadline = Date.now() + Math.max(1, timeoutMs)
  let ranOutOfTime = false
  const dirCache = new Map<string, Promise<boolean>>()

  for (
    let batchStart = 0;
    batchStart < entries.length;
    batchStart += GLOB_PARALLEL_STAT_BATCH_SIZE
  ) {
    if (signal.aborted) {
      throw signal.reason ?? new Error('The operation was aborted')
    }
    if (Date.now() >= deadline) {
      ranOutOfTime = true
      break
    }
    const batchEnd = Math.min(
      batchStart + GLOB_PARALLEL_STAT_BATCH_SIZE,
      entries.length,
    )
    let nextIdx = batchStart
    const workerCount = Math.max(1, concurrency)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIdx < batchEnd) {
          if (signal.aborted) return
          if (Date.now() >= deadline) {
            ranOutOfTime = true
            return
          }
          const item = entries[nextIdx++]!
          try {
            const parentOk = await isNonSymlinkAncestorDir(
              dirname(item.path),
              rootPath,
              dirCache,
              signal,
            )
            if (parentOk && !signal.aborted) {
              const st = await lstat(item.path, { bigint: true })
              item.modified = st.mtimeNs
            }
          } catch {
            // Unstat'd files stay modified: null and sort last
          }
        }
      }),
    )
    if (ranOutOfTime) break
  }

  entries.sort((a, b) => {
    if (a.modified === b.modified) return 0
    if (a.modified === null) return 1
    if (b.modified === null) return -1
    return a.modified < b.modified ? -1 : 1
  })
  return { paths: entries.map(e => e.path), ranOutOfTime }
}

/**
 * Extracts the static base directory from a glob pattern.
 * The base directory is everything before the first glob special character (* ? [ {).
 * Returns the directory portion and the remaining relative pattern.
 */
export function extractGlobBaseDirectory(pattern: string): {
  baseDir: string
  relativePattern: string
} {
  // Find the first glob special character: *, ?, [, {
  const globChars = /[*?[{]/
  const match = pattern.match(globChars)

  if (!match || match.index === undefined) {
    // No glob characters - this is a literal path
    // Return the directory portion and filename as pattern
    const dir = dirname(pattern)
    const file = basename(pattern)
    return { baseDir: dir, relativePattern: file }
  }

  // Get everything before the first glob character
  const staticPrefix = pattern.slice(0, match.index)

  // Find the last path separator in the static prefix
  const lastSepIndex = Math.max(
    staticPrefix.lastIndexOf('/'),
    staticPrefix.lastIndexOf(sep),
  )

  if (lastSepIndex === -1) {
    // No path separator before the glob - pattern is relative to cwd
    return { baseDir: '', relativePattern: pattern }
  }

  let baseDir = staticPrefix.slice(0, lastSepIndex)
  const relativePattern = pattern.slice(lastSepIndex + 1)

  // Handle root directory patterns (e.g., /*.txt on Unix or C:/*.txt on Windows)
  // When lastSepIndex is 0, baseDir is empty but we need to use '/' as the root
  if (baseDir === '' && lastSepIndex === 0) {
    baseDir = '/'
  }

  // Handle Windows drive root paths (e.g., C:/*.txt)
  // 'C:' means "current directory on drive C" (relative), not root
  // We need 'C:/' or 'C:\' for the actual drive root
  if (getPlatform() === 'windows' && /^[A-Za-z]:$/.test(baseDir)) {
    baseDir = baseDir + sep
  }

  return { baseDir, relativePattern }
}

export type RelativeGlobSearchScope = {
  sessionFolder: string
  folders: string[]
  searchDir: string
  relativePattern: string
  maxDepth: number | undefined
}

const GLOB_META_RE = /[*?[\]{}!\\]/

/**
 * Official 2.1.336 `hKo(pattern, cwd)` (#208) — narrow relative glob patterns
 * that begin with literal folder segment(s) (e.g. `src/**\/*.ts`, `src/*.ts`)
 * so ripgrep searches only that subfolder (and passes `--max-depth` when there
 * is no `**` / brace / bracket / escape).
 */
export function extractRelativeGlobSearchScope(
  pattern: string,
  cwd: string,
  opts?: {
    platform?: string
    noIgnore?: boolean
    hidden?: boolean
  },
): RelativeGlobSearchScope | null {
  const platform = opts?.platform ?? getPlatform()
  const noIgnore =
    opts?.noIgnore ??
    isEnvTruthy(process.env.CLAUDE_CODE_GLOB_NO_IGNORE || 'true')
  const hidden =
    opts?.hidden ?? isEnvTruthy(process.env.CLAUDE_CODE_GLOB_HIDDEN || 'true')

  if (
    !cwd ||
    platform === 'windows' ||
    !noIgnore ||
    !hidden ||
    isAbsolute(pattern) ||
    pattern.startsWith('#')
  ) {
    return null
  }
  const segments = pattern.split('/')
  if (
    segments.some(
      seg => seg === '' || seg === '.' || seg === '..' || seg !== seg.trim(),
    )
  ) {
    return null
  }
  const firstGlobIdx = segments.findIndex(seg => GLOB_META_RE.test(seg))
  const folders =
    firstGlobIdx === -1
      ? segments.slice(0, -1)
      : segments.slice(0, firstGlobIdx)
  if (folders.length === 0) return null
  const searchDir = join(cwd, ...folders)
  if (isUncOrNtObjectPath(searchDir)) return null
  const rest = segments.slice(folders.length)
  if (rest.length === 0) return null
  const relativePattern = `/${rest.join('/')}`
  const maxDepth = /\*\*|[[\]{}\\]/.test(relativePattern)
    ? undefined
    : rest.length
  return {
    sessionFolder: cwd,
    folders,
    searchDir,
    relativePattern,
    maxDepth,
  }
}

/** Verify every leading folder component under `baseDir` is a real non-symlink directory (`zKn`). */
async function areLeadingFoldersPlainDirectories(
  baseDir: string,
  folders: readonly string[],
): Promise<boolean> {
  let current = baseDir
  for (const seg of folders) {
    current = join(current, seg)
    try {
      const st = await lstat(current)
      if (!st.isDirectory()) return false
    } catch {
      return false
    }
  }
  return true
}

export async function glob(
  filePattern: string,
  cwd: string,
  { limit, offset }: { limit: number; offset: number },
  abortSignal: AbortSignal,
  toolPermissionContext: ToolPermissionContext,
): Promise<{
  files: string[]
  truncated: boolean
  timedOut?: boolean
  stoppedByMessage?: boolean
}> {
  let searchDir = cwd
  let searchPattern = filePattern
  let maxDepth: number | undefined

  const noIgnore = isEnvTruthy(process.env.CLAUDE_CODE_GLOB_NO_IGNORE || 'true')
  const hidden = isEnvTruthy(process.env.CLAUDE_CODE_GLOB_HIDDEN || 'true')

  // Handle absolute paths by extracting the base directory and converting to relative pattern
  // ripgrep's --glob flag only works with relative patterns
  if (isAbsolute(filePattern)) {
    const { baseDir, relativePattern } = extractGlobBaseDirectory(filePattern)
    if (baseDir) {
      searchDir = baseDir
      searchPattern = relativePattern
    }
  } else {
    // Official 2.1.336 (#208): narrow relative patterns like `src/**/*.ts` to
    // their leading literal folder (`searchDir`) + `--max-depth` when safe.
    const relativeScope = extractRelativeGlobSearchScope(filePattern, cwd, {
      noIgnore,
      hidden,
    })
    if (
      relativeScope &&
      (await areLeadingFoldersPlainDirectories(
        relativeScope.sessionFolder,
        relativeScope.folders,
      ))
    ) {
      searchDir = relativeScope.searchDir
      searchPattern = relativeScope.relativePattern
      maxDepth = relativeScope.maxDepth
    }
  }

  const approved = takeApprovedFileToolPath(searchDir)
  const root = await openSearchRoot(searchDir, approved)
  if (!root) {
    // Official 2.1.353 (#203): if the session folder or target path does not
    // exist on disk (e.g. deleted CWD or missing directory), report an error
    // instead of silently returning "No files found".
    if (searchDir === cwd) {
      throw new Error(`Directory does not exist: ${searchDir}`)
    }
    return { files: [], truncated: false }
  }
  // Official 2.1.334 (#514): strip leading `./` from relative glob patterns.
  const normalizedPattern = normalizeLeadingDotSlashGlob(searchPattern, root)

  // Use ripgrep for better memory performance
  // --files: list files instead of searching content
  // --glob: filter by pattern
  // --no-ignore: don't respect .gitignore (default true, set CLAUDE_CODE_GLOB_NO_IGNORE=false to respect .gitignore)
  // --hidden: include hidden files (default true, set CLAUDE_CODE_GLOB_HIDDEN=false to exclude)
  // Note: use || instead of ?? to treat empty string as unset (defaulting to true)
  const baseArgs = [
    '--files',
    '--glob',
    normalizedPattern,
    ...(noIgnore ? ['--no-ignore'] : []),
    ...(hidden ? ['--hidden'] : []),
    ...(maxDepth === undefined ? [] : ['--max-depth', String(maxDepth)]),
    ...getRipgrepNoFollowAnyArgs(root),
  ]

  let absolutePaths: string[]
  let timedOut = false
  try {
    // Official 2.1.353 (#203): validateInput skips stat on UNC/network/WSL paths
    // before permission approval to avoid NTLM leaks. After approval, check that
    // the path exists inside try/finally so `root` is always closed on error.
    if (searchDir.startsWith('\\\\') || searchDir.startsWith('//')) {
      try {
        const stats = await getFsImplementation().stat(searchDir)
        if (!stats.isDirectory()) {
          throw new Error(`Path is not a directory: ${searchDir}`)
        }
      } catch (e: unknown) {
        if (isENOENT(e)) {
          throw new Error(`Directory does not exist: ${searchDir}`)
        }
        throw e
      }
    }

    await root.recheckBeforeSpawn()
    for (const pattern of compileReadDenyRgGlobs(toolPermissionContext, root)) {
      baseArgs.push('--glob', pattern)
    }

    for (const exclusion of await getGlobExclusionsForPluginCache(searchDir)) {
      baseArgs.push('--glob', exclusion)
    }

    // Official 2.1.333 (#331): skip ~/Library/Containers and ~/Library/Group Containers
    // on macOS when searching from an ancestor folder, unless pattern names Containers.
    const globBase =
      root.relativeOutput || root.spawnCwd === root.canonical
        ? root.canonical
        : root.spawnCwd
    for (const containerExcl of getMacosContainerExclusionGlobs(
      root.canonical,
      globBase,
      [normalizedPattern],
    )) {
      baseArgs.push('--glob', containerExcl)
    }

    const sortedArgs = [...baseArgs, '--sort=modified']
    let useParallelWalk = shouldUseParallelWindowsGlobWalk(root)
    const startedAt = Date.now()

    const runRg = async (
      rgArgs: string[],
    ): Promise<{ lines: string[]; timedOut: boolean }> => {
      try {
        const lines = await ripGrep(rgArgs, root.target, abortSignal, {
          rejectOnInputError: true,
          cwd: root.spawnCwd,
        })
        return { lines, timedOut: false }
      } catch (err) {
        // Official 2.1.332 (#92): when search stops at its time limit, list
        // whatever files were found so far instead of failing with no output.
        if (
          err instanceof RipgrepTimeoutError &&
          err.partialResults.length > 0
        ) {
          return { lines: err.partialResults, timedOut: true }
        }
        throw err
      }
    }

    let rgResult = await runRg(useParallelWalk ? baseArgs : sortedArgs)
    if (
      useParallelWalk &&
      !rgResult.timedOut &&
      !abortSignal.aborted &&
      hitRipgrepOutputBufferCeiling(rgResult.lines)
    ) {
      useParallelWalk = false
      rgResult = await runRg(sortedArgs)
    }
    timedOut = rgResult.timedOut

    absolutePaths = rgResult.lines.map(p =>
      isAbsolute(p) ? p : join(root.canonical, p),
    )

    if (useParallelWalk) {
      const timeoutMs = getGlobTimeoutMs()
      const remainingMs = Math.max(
        startedAt + timeoutMs - Date.now(),
        timeoutMs / 4,
      )
      const sorted = await sortPathsByMtimeParallel(
        absolutePaths,
        root.canonical,
        remainingMs,
        abortSignal,
      )
      absolutePaths = sorted.paths
      if (sorted.ranOutOfTime) timedOut = true
    }
  } finally {
    await root.close()
  }

  const truncated = absolutePaths.length > offset + limit
  const files = absolutePaths.slice(offset, offset + limit)
  const stoppedByMessage =
    abortSignal.aborted && isInterruptAbortReason(abortSignal.reason)

  return {
    files,
    truncated,
    ...(timedOut ? { timedOut: true } : {}),
    ...(stoppedByMessage ? { stoppedByMessage: true } : {}),
  }
}

import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  writeFileSync as fsWriteFileSync,
  openSync,
  readFileSync,
  readlinkSync,
  type Stats,
  writeSync,
} from 'fs'
import {
  open as fsOpen,
  readlink as fsReadlink,
  realpath,
  stat,
} from 'fs/promises'
import { homedir } from 'os'
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
  sep,
} from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import { getCwd } from '../utils/cwd.js'
import { logForDebugging } from './debug.js'
import { getErrnoCode, isENOENT } from './errors.js'
import { detectLineEndingsForString, type LineEndingType } from './fileRead.js'
import { fileReadCache } from './fileReadCache.js'
import {
  getFsImplementation,
  readBoundedFromFdSync,
  readBoundedFromHandle,
  safeResolvePath,
} from './fsOperations.js'
import { logError } from './log.js'
import { expandPath } from './path.js'
import { getPlatform } from './platform.js'
import { renameSyncWithAdaptiveRetry } from './renameRetry.js'

export type File = {
  filename: string
  content: string
}

/**
 * Check if a path exists asynchronously.
 */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

export const MAX_OUTPUT_SIZE = 0.25 * 1024 * 1024 // 0.25MB in bytes

export function readFileSafe(filepath: string): string | null {
  try {
    const fs = getFsImplementation()
    return fs.readFileSync(filepath, { encoding: 'utf8' })
  } catch (error) {
    logError(error)
    return null
  }
}

/**
 * Get the normalized modification time of a file in milliseconds.
 * Uses Math.floor to ensure consistent timestamp comparisons across file operations,
 * reducing false positives from sub-millisecond precision changes (e.g., from IDE
 * file watchers that touch files without changing content).
 */
export function getFileModificationTime(filePath: string): number {
  const fs = getFsImplementation()
  return Math.floor(fs.statSync(filePath).mtimeMs)
}

/**
 * Async variant of getFileModificationTime. Same floor semantics.
 * Use this in async paths (getChangedFiles runs every turn on every readFileState
 * entry — sync statSync there triggers the slow-operation indicator on network/
 * slow disks).
 */
export async function getFileModificationTimeAsync(
  filePath: string,
): Promise<number> {
  const s = await getFsImplementation().stat(filePath)
  return Math.floor(s.mtimeMs)
}

export type WriteTextContentOptions = {
  allowSymlinkTarget?: (resolvedTarget: string) => boolean
  onRefuseSymlink?: (filePath: string) => Error
  /** Preserve per-line CRLF/LF endings already embedded in `content`. */
  preserveLineEndings?: boolean
}

export function writeTextContent(
  filePath: string,
  content: string,
  encoding: BufferEncoding,
  endings: LineEndingType,
  options?: WriteTextContentOptions,
): void {
  let toWrite = content
  if (!options?.preserveLineEndings && endings === 'CRLF') {
    // Normalize any existing CRLF to LF first so a new_string that already
    // contains \r\n (raw model output) doesn't become \r\r\n after the join.
    toWrite = content.replaceAll('\r\n', '\n').split('\n').join('\r\n')
  }

  writeFileSyncAndFlush_DEPRECATED(filePath, toWrite, {
    encoding,
    allowSymlink: options?.allowSymlinkTarget ?? false,
    onRefuseSymlink: options?.onRefuseSymlink,
  })
}

export { detectFileEncoding } from './fileEncoding.js'

export function detectLineEndings(
  filePath: string,
  encoding: BufferEncoding = 'utf8',
): LineEndingType {
  try {
    const fs = getFsImplementation()
    const { resolvedPath } = safeResolvePath(fs, filePath)
    const { buffer, bytesRead } = fs.readSync(resolvedPath, { length: 4096 })

    const content = buffer.toString(encoding, 0, bytesRead)
    return detectLineEndingsForString(content)
  } catch (error) {
    logError(error)
    return 'LF'
  }
}

export function convertLeadingTabsToSpaces(content: string): string {
  // The /gm regex scans every line even on no-match; skip it entirely
  // for the common tab-free case.
  if (!content.includes('\t')) return content
  return content.replace(/^\t+/gm, _ => '  '.repeat(_.length))
}

export function getAbsoluteAndRelativePaths(path: string | undefined): {
  absolutePath: string | undefined
  relativePath: string | undefined
} {
  const absolutePath = path ? expandPath(path) : undefined
  const relativePath = absolutePath
    ? relative(getCwd(), absolutePath)
    : undefined
  return { absolutePath, relativePath }
}

export function getDisplayPath(filePath: string): string {
  // Use relative path if file is in the current working directory
  const { relativePath } = getAbsoluteAndRelativePaths(filePath)
  if (relativePath && !relativePath.startsWith('..')) {
    return relativePath
  }

  // Use tilde notation for files in home directory
  const homeDir = homedir()
  if (filePath.startsWith(homeDir + sep)) {
    return '~' + filePath.slice(homeDir.length)
  }

  // Otherwise return the absolute path
  return filePath
}

/**
 * Find files with the same name but different extensions in the same directory.
 *
 * densable 2.1.227 `kmt` — async `readdir` so file-not-found suggestions do not
 * stall the event loop on large directories (official changelog perf bullet).
 *
 * @param filePath The path to the file that doesn't exist
 * @returns The found file with a different extension, or undefined if none found
 */

export async function findSimilarFile(
  filePath: string,
): Promise<string | undefined> {
  const fs = getFsImplementation()
  try {
    const dir = dirname(filePath)
    const fileBaseName = basename(filePath, extname(filePath))

    // densable: await gr().readdir(r) — async, withFileTypes Dirent list
    const files = await fs.readdir(dir)

    // Find files with the same base name but different extension
    const similarFiles = files.filter(
      file =>
        basename(file.name, extname(file.name)) === fileBaseName &&
        join(dir, file.name) !== filePath,
    )

    // Return just the filename of the first match if found
    const firstMatch = similarFiles[0]
    if (firstMatch) {
      return firstMatch.name
    }
    return undefined
  } catch (error) {
    // densable: if (!nr(r)) E(`findSimilarFile failed for ${e}: ${r}`)
    // Missing dir (ENOENT) is expected; for other errors log and return undefined
    if (!isENOENT(error)) {
      logForDebugging(
        `findSimilarFile failed for ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
        { level: 'error' },
      )
    }
    return undefined
  }
}

/**
 * Marker included in file-not-found error messages that contain a cwd note.
 * UI renderers check for this to show a short "File not found" message.
 */
export const FILE_NOT_FOUND_CWD_NOTE = 'Note: your current working directory is'

/**
 * Suggests a corrected path under the current working directory when a file/directory
 * is not found. Detects the "dropped repo folder" pattern where the model constructs
 * an absolute path missing the repo directory component.
 *
 * Example:
 *   cwd = /Users/zeeg/src/currentRepo
 *   requestedPath = /Users/zeeg/src/foobar           (doesn't exist)
 *   returns        /Users/zeeg/src/currentRepo/foobar (if it exists)
 *
 * @param requestedPath - The absolute path that was not found
 * @returns The corrected path if found under cwd, undefined otherwise
 */
export async function suggestPathUnderCwd(
  requestedPath: string,
  baseCwd?: string,
): Promise<string | undefined> {
  const cwd = baseCwd ?? getCwd()
  const cwdParent = dirname(cwd)

  // Resolve symlinks in the requested path's parent directory (e.g., /tmp -> /private/tmp on macOS)
  // so the prefix comparison works correctly against the cwd (which is already realpath-resolved).
  let resolvedPath = requestedPath
  try {
    const resolvedDir = await realpath(dirname(requestedPath))
    resolvedPath = join(resolvedDir, basename(requestedPath))
  } catch {
    // Parent directory doesn't exist, use the original path
  }

  // Only check if the requested path is under cwd's parent but not under cwd itself.
  // When cwdParent is the root directory (e.g., '/'), use it directly as the prefix
  // to avoid a double-separator '//' that would never match.
  const cwdParentPrefix = cwdParent === sep ? sep : cwdParent + sep
  if (
    !resolvedPath.startsWith(cwdParentPrefix) ||
    resolvedPath.startsWith(cwd + sep) ||
    resolvedPath === cwd
  ) {
    return undefined
  }

  // Get the relative path from the parent directory
  const relFromParent = relative(cwdParent, resolvedPath)

  // Check if the same relative path exists under cwd
  const correctedPath = join(cwd, relFromParent)
  try {
    await stat(correctedPath)
    return correctedPath
  } catch {
    return undefined
  }
}

export const COMPACT_LINE_PREFIX_KILLSWITCH =
  'tengu_compact_line_prefix_killswitch'

export type FileGateReader = (gate: string, fallback: boolean) => boolean

class FileGateSlot {
  reader: FileGateReader | null = null
  register(next: FileGateReader | null): FileGateReader | null {
    const prev = this.reader
    this.reader = next
    return prev
  }
}

// Hoisted var avoids TDZ when circular imports (growthbook.ts) register during module evaluation
var _fileGateReader: FileGateReader | null = null

/**
 * Swap the feature-gate reader; returns the previous. Mirrors
 * `registerAccountOnHoldGateReader` (densable `de`).
 *
 * This module used to import `getFeatureValue_CACHED_MAY_BE_STALE` directly.
 * That single edge pulled the whole analytics/auth tree in and put `file.ts`
 * — and through it `settings/settings.ts` — inside the 770-module import
 * cycle. Reversing the direction drops `file.ts` to 36 modules and
 * `settings.ts` to 91. See docs/task/task-017-session-storage-hub-split.md.
 *
 * No reader registered reads the same as an unwarmed GrowthBook cache: the
 * caller's fallback. `getFeatureValue_CACHED_MAY_BE_STALE` makes no stronger
 * promise — `_CACHED_MAY_BE_STALE` is in its name.
 */
export function registerFileGateReader(
  reader: FileGateReader | null,
): FileGateReader | null {
  const prev = _fileGateReader
  _fileGateReader = reader
  return prev
}

/**
 * Whether to use the compact line-number prefix format (`N\t` instead of
 * `     N→`). The padded-arrow format costs 9 bytes/line overhead; at
 * 1.35B Read calls × 132 lines avg this is 2.18% of fleet uncached input
 * (bq-queries/read_line_prefix_overhead_verify.sql).
 *
 * Ant soak validated no Edit error regression (6.29% vs 6.86% baseline).
 * Killswitch pattern: GB can disable if issues surface externally.
 */
export function isCompactLinePrefixEnabled(): boolean {
  // 3P default: killswitch off = compact format enabled. Client-side only —
  // no server support needed, safe for Bedrock/Vertex/Foundry.
  const reader = _fileGateReader
  if (!reader) return true
  try {
    return !reader(COMPACT_LINE_PREFIX_KILLSWITCH, false)
  } catch {
    return true
  }
}

/**
 * Adds cat -n style line numbers to the content.
 */
export function addLineNumbers({
  content,
  // 1-indexed
  startLine,
}: {
  content: string
  startLine: number
}): string {
  if (!content) {
    return ''
  }

  const lines = content.split(/\r?\n/)

  if (isCompactLinePrefixEnabled()) {
    return lines
      .map((line, index) => `${index + startLine}\t${line}`)
      .join('\n')
  }

  return lines
    .map((line, index) => {
      const numStr = String(index + startLine)
      if (numStr.length >= 6) {
        return `${numStr}→${line}`
      }
      return `${numStr.padStart(6, ' ')}→${line}`
    })
    .join('\n')
}

/**
 * Inverse of addLineNumbers — strips the `N→` or `N\t` prefix from a single
 * line. Co-located so format changes here and in addLineNumbers stay in sync.
 */
export function stripLineNumberPrefix(line: string): string {
  const match = line.match(/^\s*\d+[\u2192\t](.*)$/)
  return match?.[1] ?? line
}

/**
 * Checks if a directory is empty.
 * @param dirPath The path to the directory to check
 * @returns true if the directory is empty or does not exist, false otherwise
 */
export function isDirEmpty(dirPath: string): boolean {
  try {
    return getFsImplementation().isDirEmptySync(dirPath)
  } catch (e) {
    // ENOENT: directory doesn't exist, consider it empty
    // Other errors (EPERM on macOS protected folders, etc.): assume not empty
    return isENOENT(e)
  }
}

/**
 * Reads a file with caching to avoid redundant I/O operations.
 * This is the preferred method for FileEditTool operations.
 */
export function readFileSyncCached(filePath: string): string {
  const { content } = fileReadCache.readFile(filePath)
  return content
}

/**
 * Writes to a file and flushes the file to disk
 * @param filePath The path to the file to write to
 * @param content The content to write to the file
 * @param options Options for writing the file, including encoding and mode
 * @deprecated Use `fs.promises.writeFile` with flush option instead for non-blocking writes.
 * Sync file writes block the event loop and cause performance issues.
 */
/**
 * Official 2.1.319 #1739 (`Sli` / `Ie` / `ut`):
 * Snapshot an existing regular file (<= 64 MiB) before falling back to an
 * in-place write, and restore it if the write fails with a disk-full or I/O
 * error (`ENOSPC`, `EIO`, `EDQUOT`, `EFBIG`) so `~/.claude.json`, settings,
 * and edited files are never left empty or truncated.
 */
export const DISK_FULL_ROLLBACK_CODES = new Set([
  'ENOSPC',
  'EIO',
  'EDQUOT',
  'EFBIG',
])

/**
 * Official 2.1.354 (#31): storage/remote-filesystem write failure codes (such
 * as sshfs / FUSE / NFS server rejections or disk-full errors) where falling
 * back to an in-place truncating write (`O_TRUNC`) would empty or corrupt the
 * existing destination file.
 */
export const STORAGE_WRITE_FAILURE_CODES = new Set([
  'ENOSPC',
  'EIO',
  'EDQUOT',
  'EFBIG',
  'ESTALE',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EROFS',
])

const FSYNC_UNSUPPORTED_CODES = new Set([
  'EINVAL',
  'EROFS',
  'ENOTSUP',
  'EOPNOTSUPP',
])

export type AtomicTempWriteDeps = {
  openSync?: typeof openSync
  writeSync?: typeof writeSync
  fsyncSync?: typeof fsyncSync
  fstatSync?: typeof fstatSync
  closeSync?: typeof closeSync
  statSync?: (path: string) => Pick<Stats, 'size'>
  onTempFileCreated?: () => void
}

/**
 * Official 2.1.354 (#31): write `content` to a sibling temp file, loop until
 * all bytes are written, flush (`fsync`), verify byte size both before and
 * after `close()` (since sshfs/FUSE/NFS often surface server storage errors on
 * `fsync` or `close` or leave a 0-byte/truncated file). Throws on any failure
 * so the caller cleans up the temp file and NEVER replaces or truncates the
 * destination file.
 */
export function writeAndVerifyTempFileSync(
  tempPath: string,
  content: string,
  encoding: BufferEncoding,
  mode?: number,
  deps?: AtomicTempWriteDeps,
): void {
  const openFn = deps?.openSync ?? openSync
  const writeFn = deps?.writeSync ?? writeSync
  const fsyncFn = deps?.fsyncSync ?? fsyncSync
  const fstatFn = deps?.fstatSync ?? fstatSync
  const closeFn = deps?.closeSync ?? closeSync
  const statFn =
    deps?.statSync ?? ((p: string) => getFsImplementation().statSync(p))

  const encoded = Buffer.from(content, encoding)
  const expectedBytes = encoded.byteLength
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_TRUNC |
    (fsConstants.O_NOFOLLOW ?? 0)
  const fd = openFn(tempPath, flags, mode ?? 0o666)
  deps?.onTempFileCreated?.()
  let closed = false
  try {
    let offset = 0
    while (offset < expectedBytes) {
      const written = writeFn(fd, encoded, offset, expectedBytes - offset)
      if (written <= 0) {
        const shortErr = new Error(
          `Short write to temp file ${tempPath}: wrote ${offset} of ${expectedBytes} bytes`,
        ) as NodeJS.ErrnoException
        shortErr.code = 'EIO'
        throw shortErr
      }
      offset += written
    }
    try {
      fsyncFn(fd)
    } catch (fsyncErr) {
      const code = getErrnoCode(fsyncErr)
      if (!code || !FSYNC_UNSUPPORTED_CODES.has(code)) {
        throw fsyncErr
      }
    }
    const fdStat = fstatFn(fd)
    if (fdStat.size !== expectedBytes) {
      const sizeErr = new Error(
        `Temp file size mismatch before close for ${tempPath}: expected ${expectedBytes} bytes, got ${fdStat.size}`,
      ) as NodeJS.ErrnoException
      sizeErr.code = 'EIO'
      throw sizeErr
    }
    closed = true
    // On sshfs/FUSE/NFS, remote server write failures frequently surface on close().
    closeFn(fd)
  } catch (err) {
    if (!closed) {
      try {
        closeFn(fd)
      } catch {
        // ignore secondary close error while propagating original write/fsync error
      }
    }
    throw err
  }

  // Re-verify persisted size after close() to catch silent FUSE/sshfs truncation.
  const postCloseStat = statFn(tempPath)
  if (postCloseStat.size !== expectedBytes) {
    const postErr = new Error(
      `Temp file size mismatch after close for ${tempPath}: expected ${expectedBytes} bytes, got ${postCloseStat.size}`,
    ) as NodeJS.ErrnoException
    postErr.code = 'EIO'
    throw postErr
  }
}
const INPLACE_SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024 // 64 MiB (`Qer`)

function snapshotRegularFileForRollback(
  targetPath: string,
): { bytes: Buffer; mode: number } | null {
  let fd: number | undefined
  try {
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NONBLOCK ?? 0) |
      (fsConstants.O_NOFOLLOW ?? 0)
    fd = openSync(targetPath, flags)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > INPLACE_SNAPSHOT_MAX_BYTES) return null
    const bytes = readFileSync(fd)
    return { bytes, mode: st.mode & 0o7777 }
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore close errors
      }
    }
  }
}

function restoreRollbackSnapshot(
  targetPath: string,
  snapshot: { bytes: Buffer; mode: number },
): boolean {
  try {
    fsWriteFileSync(targetPath, snapshot.bytes, { flush: true })
    try {
      chmodSync(targetPath, snapshot.mode)
    } catch {
      // ignore chmod errors during rollback
    }
    return true
  } catch {
    return false
  }
}

export function writeFileSyncAndFlush_DEPRECATED(
  filePath: string,
  content: string,
  options: {
    encoding: BufferEncoding
    mode?: number
    allowSymlink?: boolean | ((resolvedTarget: string) => boolean)
    onRefuseSymlink?: (filePath: string) => Error
  } = { encoding: 'utf-8' },
): void {
  const fs = getFsImplementation()
  const allowSymlink = options.allowSymlink ?? true
  const makeRefusal = (): Error =>
    options.onRefuseSymlink
      ? options.onRefuseSymlink(filePath)
      : new Error(
          `Refusing to write ${filePath}: it is a symbolic link. Write to the link's target path instead.`,
        )

  // Check if the target file is a symlink to preserve it for all users
  // Note: We don't use safeResolvePath here because we need to manually handle
  // symlinks to ensure we write to the target while preserving the symlink itself
  let targetPath = filePath
  let firstLinkTarget: string | undefined
  try {
    firstLinkTarget = fs.readlinkSync(filePath)
  } catch {
    // ENOENT (doesn't exist) or EINVAL (not a symlink) — keep targetPath = filePath
  }
  if (firstLinkTarget !== undefined) {
    if (allowSymlink === false) {
      throw makeRefusal()
    }
    if (typeof allowSymlink === 'function') {
      let cur = filePath
      const visited = new Set<string>()
      let hops = 0
      for (; hops < 64; hops++) {
        if (visited.has(cur)) throw makeRefusal()
        visited.add(cur)
        let linkTarget: string
        try {
          linkTarget = hops === 0 ? firstLinkTarget : fs.readlinkSync(cur)
        } catch (err) {
          if (hops > 0 && getErrnoCode(err) === 'EINVAL') break
          throw makeRefusal()
        }
        const next = isAbsolute(linkTarget)
          ? linkTarget
          : resolve(dirname(cur), linkTarget)
        if (!allowSymlink(next) || next === filePath) {
          throw makeRefusal()
        }
        cur = next
      }
      if (hops === 0 || hops >= 64) {
        throw makeRefusal()
      }
      const resolved = safeResolvePath(fs, cur)
      if (
        !resolved.isCanonical ||
        !allowSymlink(resolved.resolvedPath) ||
        resolved.resolvedPath === filePath
      ) {
        throw makeRefusal()
      }
      targetPath = resolved.resolvedPath
    } else {
      targetPath = isAbsolute(firstLinkTarget)
        ? firstLinkTarget
        : resolve(dirname(filePath), firstLinkTarget)
    }
    logForDebugging(`Writing through symlink: ${filePath} -> ${targetPath}`)
  }

  // Try atomic write first
  const tempPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`

  // Check if target file exists and get its permissions (single stat, reused in both atomic and fallback paths)
  let targetMode: number | undefined
  let targetExists = false
  try {
    targetMode = fs.statSync(targetPath).mode
    targetExists = true
    logForDebugging(`Preserving file permissions: ${targetMode.toString(8)}`)
  } catch (e) {
    if (!isENOENT(e)) throw e
    if (options.mode !== undefined) {
      // Use provided mode for new files
      targetMode = options.mode
      logForDebugging(
        `Setting permissions for new file: ${targetMode.toString(8)}`,
      )
    }
  }

  let atomicStage: 'create_temp' | 'write_temp' | 'chmod_temp' | 'rename' =
    'create_temp'
  try {
    logForDebugging(`Writing to temp file: ${tempPath}`)

    const createMode =
      !targetExists && options.mode !== undefined ? options.mode : undefined
    writeAndVerifyTempFileSync(
      tempPath,
      content,
      options.encoding,
      createMode,
      {
        onTempFileCreated: () => {
          atomicStage = 'write_temp'
        },
      },
    )
    logForDebugging(
      `Temp file written and verified successfully, size: ${Buffer.byteLength(content, options.encoding)} bytes`,
    )

    // For existing files or if mode was not set atomically, apply permissions
    if (targetExists && targetMode !== undefined) {
      atomicStage = 'chmod_temp'
      try {
        chmodSync(tempPath, targetMode)
        logForDebugging(`Applied original permissions to temp file`)
      } catch (chmodErr) {
        const chmodCode = getErrnoCode(chmodErr)
        // sshfs / FUSE / FAT mounts may refuse chmod on a newly created temp file
        // even when write + rename succeed; keep going rather than falling back to
        // truncating the target in place.
        if (
          chmodCode === 'EPERM' ||
          chmodCode === 'ENOTSUP' ||
          chmodCode === 'EOPNOTSUPP' ||
          chmodCode === 'EINVAL'
        ) {
          logForDebugging(
            `Could not chmod temp file ${tempPath} (${chmodCode}); proceeding with atomic rename`,
          )
        } else {
          throw chmodErr
        }
      }
    }

    // densable 2.1.234 #51 + 2.1.319 #1792 (`yli`) — adaptive rename retry
    atomicStage = 'rename'
    logForDebugging(`Renaming ${tempPath} to ${targetPath}`)
    renameSyncWithAdaptiveRetry(tempPath, targetPath, (from, to) =>
      fs.renameSync(from, to),
    )
    logForDebugging(`File ${targetPath} written atomically`)
  } catch (atomicError) {
    logForDebugging(`Failed to write file atomically: ${atomicError}`, {
      level: 'error',
    })
    logEvent('tengu_atomic_write_error', {})

    // Check whether the temp file actually existed BEFORE unlinking it so a
    // mid-write EROFS/EPERM/EACCES never masquerades as a blocked parent dir
    // and falls through to an in-place O_TRUNC write.
    let tempExistedBeforeCleanup = false
    try {
      tempExistedBeforeCleanup = fs.existsSync(tempPath)
    } catch {
      tempExistedBeforeCleanup = false
    }

    // Clean up temp file on error
    try {
      logForDebugging(`Cleaning up temp file: ${tempPath}`)
      fs.unlinkSync(tempPath)
    } catch (cleanupError) {
      logForDebugging(`Failed to clean up temp file: ${cleanupError}`)
    }

    // Official 2.1.354 (#31) & 2.1.348 (#485): NEVER fall back to truncating
    // the destination in-place if writing/flushing/verifying an already-created
    // temp file failed due to a storage/server/I/O error (e.g. sshfs server
    // refusing content, ENOSPC, EIO, EDQUOT, EFBIG, mid-write EROFS/EPERM).
    // Rethrow so the original file stays intact.
    // DO fall back to direct in-place write when creating the sibling temp file
    // in a read-only parent directory is blocked (EACCES/EPERM/EROFS before the
    // temp file exists — e.g. Linux sandbox where ~/.claude.json is writable
    // inside a read-only parent folder), or when rename hits a permission /
    // cross-device error.
    const atomicCode = getErrnoCode(atomicError)
    const isParentDirBlocked =
      (atomicCode === 'EACCES' ||
        atomicCode === 'EPERM' ||
        atomicCode === 'EROFS') &&
      atomicStage === 'create_temp' &&
      !tempExistedBeforeCleanup
    const isRenamePermissionOrCrossDevice =
      atomicStage === 'rename' &&
      (atomicCode === 'EACCES' ||
        atomicCode === 'EPERM' ||
        atomicCode === 'EROFS' ||
        atomicCode === 'EXDEV' ||
        atomicCode === 'ENOTSUP' ||
        atomicCode === 'EOPNOTSUPP')
    const canSafelyFallbackInPlace =
      atomicCode !== undefined &&
      (isParentDirBlocked ||
        (!STORAGE_WRITE_FAILURE_CODES.has(atomicCode) &&
          isRenamePermissionOrCrossDevice))
    if (!canSafelyFallbackInPlace) {
      throw atomicError
    }

    // Fallback to non-atomic in-place write.
    // Official 2.1.319 #1739: snapshot existing regular file before truncating
    // in-place, and roll back if the write fails with ENOSPC/EIO/EDQUOT/EFBIG.
    const rollbackSnapshot = targetExists
      ? snapshotRegularFileForRollback(targetPath)
      : null
    logForDebugging(`Falling back to non-atomic write for ${targetPath}`)
    try {
      if (allowSymlink !== true && getPlatform() !== 'windows') {
        const flags =
          fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_TRUNC |
          (fsConstants.O_NOFOLLOW ?? 0)
        const fd = openSync(
          targetPath,
          flags,
          !targetExists && options.mode !== undefined ? options.mode : 0o666,
        )
        try {
          const encoded = Buffer.from(content, options.encoding)
          writeSync(fd, encoded, 0, encoded.byteLength, 0)
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
      } else {
        const fallbackOptions: {
          encoding: BufferEncoding
          flush: boolean
          mode?: number
        } = {
          encoding: options.encoding,
          flush: true,
        }
        // Only set mode for new files
        if (!targetExists && options.mode !== undefined) {
          fallbackOptions.mode = options.mode
        }

        fsWriteFileSync(targetPath, content, fallbackOptions)
      }
      logForDebugging(
        `File ${targetPath} written successfully with non-atomic fallback`,
      )
    } catch (fallbackError) {
      const code = getErrnoCode(fallbackError)
      if (
        rollbackSnapshot !== null &&
        code !== undefined &&
        DISK_FULL_ROLLBACK_CODES.has(code)
      ) {
        const restored = restoreRollbackSnapshot(targetPath, rollbackSnapshot)
        logForDebugging(
          `In-place write failed (${code}); rollback ${restored ? 'restored previous contents' : 'failed'} for ${targetPath}`,
          { level: 'warn' },
        )
      }
      logForDebugging(`Non-atomic write also failed: ${fallbackError}`)
      throw fallbackError
    }
  }
}

export function getDesktopPath(): string {
  const platform = getPlatform()
  const homeDir = homedir()

  if (platform === 'macos') {
    return join(homeDir, 'Desktop')
  }

  if (platform === 'windows') {
    // For WSL, try to access Windows desktop
    const windowsHome = process.env.USERPROFILE
      ? process.env.USERPROFILE.replace(/\\/g, '/')
      : null

    if (windowsHome) {
      const wslPath = windowsHome.replace(/^[A-Z]:/, '')
      const desktopPath = `/mnt/c${wslPath}/Desktop`

      if (getFsImplementation().existsSync(desktopPath)) {
        return desktopPath
      }
    }

    // Fallback: try to find desktop in typical Windows user location
    try {
      const usersDir = '/mnt/c/Users'
      const userDirs = getFsImplementation().readdirSync(usersDir)

      for (const user of userDirs) {
        if (
          user.name === 'Public' ||
          user.name === 'Default' ||
          user.name === 'Default User' ||
          user.name === 'All Users'
        ) {
          continue
        }

        const potentialDesktopPath = join(usersDir, user.name, 'Desktop')

        if (getFsImplementation().existsSync(potentialDesktopPath)) {
          return potentialDesktopPath
        }
      }
    } catch (error) {
      logError(error)
    }
  }

  // Linux/unknown platform fallback
  const desktopPath = join(homeDir, 'Desktop')
  if (getFsImplementation().existsSync(desktopPath)) {
    return desktopPath
  }

  // If Desktop folder doesn't exist, fallback to home directory
  return homeDir
}

/**
 * Validates that a file size is within the specified limit.
 * densable 2.1.227 perf: async `stat` so at-mention size checks do not stall
 * the event loop on slow FS (pairs with async findSimilarFile).
 *
 * @param filePath The path to the file to validate
 * @param maxSizeBytes The maximum allowed file size in bytes
 * @returns true if file size is within limit, false otherwise
 */
export async function isFileWithinReadSizeLimit(
  filePath: string,
  maxSizeBytes: number = MAX_OUTPUT_SIZE,
): Promise<boolean> {
  try {
    const stats = await getFsImplementation().stat(filePath)
    return stats.size <= maxSizeBytes
  } catch {
    // If we can't stat the file, return false to indicate validation failure
    return false
  }
}

/**
 * Normalize a file path for comparison, handling platform differences.
 * On Windows, normalizes path separators and converts to lowercase for
 * case-insensitive comparison.
 */
export function normalizePathForComparison(filePath: string): string {
  // Use path.normalize() to clean up redundant separators and resolve . and ..
  let normalized = normalize(filePath)

  // Convert separators to a stable slash form so comparison behavior stays
  // consistent across platforms and in tests that use POSIX-style fixtures.
  normalized = normalized.replace(/\\/g, '/')

  // On Windows, normalize case for case-insensitive comparison.
  if (getPlatform() === 'windows') {
    normalized = normalized.toLowerCase()
  }

  return normalized
}

/**
 * Compare two file paths for equality, handling Windows case-insensitivity.
 */
export function pathsEqual(path1: string, path2: string): boolean {
  return normalizePathForComparison(path1) === normalizePathForComparison(path2)
}

/**
 * 2.1.323 #1985 (SEA `x5t` / `btr` / `cdi` / `cfe` / `aP` / `C3t` @278754460 & @280432911):
 * Guard Edit and Bash against OOM on 0-byte synthetic `/proc` files and
 * hanging / OOM on device files, FIFOs, and sockets.
 */
export const MAX_UNSIZED_FILE_BYTES = 10 * 1024 * 1024 // 10 MiB (SEA `x5t`)

const BLOCKED_DEVICE_OR_PROC_PATHS = new Set([
  '/dev/zero',
  '/dev/random',
  '/dev/urandom',
  '/dev/full',
  '/dev/stdin',
  '/dev/stdout',
  '/dev/stderr',
  '/dev/tty',
  '/dev/console',
  '/dev/fd/0',
  '/dev/fd/1',
  '/dev/fd/2',
  '/proc/kmsg',
  '/proc/kcore',
  '/proc/vmcore',
])
const PROC_ROOT_RE = /^\/proc\/[^/]+\/root(?=\/)/
const PROC_TASK_RE = /^(\/proc\/[^/]+)\/task\/[^/]+(?=\/)/
const PROC_SELF_CWD_RE = new RegExp(`^/proc/(?:self|${process.pid})/cwd(?=/)`)
const PROC_INDIRECT_RE =
  /^\/proc\/[^/]+\/cwd\/|^\/proc\/[^/]+\/fd\/\d+\/|^\/dev\/fd\/\d+\/|^\/dev\/(?:stdin|stdout|stderr)\/|^\/proc\/[^/]+\/map_files(\/|$)/
const PROC_OTHER_FD_RE = new RegExp(
  `^/proc/(?!self/|${process.pid}/)[^/]+/fd/\\d+$`,
)
const DEV_TTY_RE = /^\/dev\/(?:pts\/(?:\d+|ptmx)|ptmx|tty[^/]*)$/
const PROC_SYNTHETIC_LEAF_RE =
  /^\/proc\/[^/]+\/(?:environ|cmdline|auxv|maps|smaps|smaps_rollup|numa_maps|pagemap|mem|stat|statm|status|syscall|stack)$/

export function isDeviceOrProcPath(targetPath: string): boolean {
  let s = normalize(targetPath).replace(/\\/g, '/')
  for (let hop = 0; ; hop++) {
    if (PROC_SELF_CWD_RE.test(s)) {
      s = normalize(s.replace(PROC_SELF_CWD_RE, () => getCwd())).replace(
        /\\/g,
        '/',
      )
    }
    if (
      BLOCKED_DEVICE_OR_PROC_PATHS.has(s) ||
      DEV_TTY_RE.test(s) ||
      PROC_INDIRECT_RE.test(s) ||
      PROC_OTHER_FD_RE.test(s) ||
      (s.startsWith('/proc/') &&
        (s.endsWith('/fd/0') || s.endsWith('/fd/1') || s.endsWith('/fd/2'))) ||
      PROC_SYNTHETIC_LEAF_RE.test(s)
    ) {
      return true
    }
    const reduced = s.replace(PROC_ROOT_RE, '').replace(PROC_TASK_RE, '$1')
    if (reduced === s) return false
    if (hop >= 8) return true
    s = reduced
  }
}

export function checkDeviceOrProcPathRefusal(
  displayPath: string,
  resolvedPath: string | undefined,
): string | undefined {
  if (resolvedPath === undefined) {
    return `Cannot resolve '${displayPath}', so it cannot be told apart from a device or process file that this tool does not read.`
  }
  if (isDeviceOrProcPath(resolvedPath)) {
    return `Cannot read '${displayPath}': this path names a device or process file that this tool does not read.`
  }
  return undefined
}

function makeNotRegularFileError(filePath: string): Error {
  return Object.assign(
    new Error('Not a regular file (device, FIFO, or socket)'),
    { code: 'ERR_NOT_REGULAR_FILE', path: filePath },
  )
}

function makeFileTooLargeError(
  filePath: string,
  size: number,
  maxBytes: number,
): Error {
  return Object.assign(new Error('File exceeds maxBytes limit'), {
    code: 'ERR_FILE_TOO_LARGE',
    path: filePath,
    size,
    maxBytes,
  })
}

export function isNotRegularFileError(err: unknown): boolean {
  return (
    err != null &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: unknown }).code === 'ERR_NOT_REGULAR_FILE'
  )
}

export function isFileTooLargeError(err: unknown): err is Error & {
  code: 'ERR_FILE_TOO_LARGE'
  maxBytes?: number
  size?: number
} {
  return (
    err != null &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: unknown }).code === 'ERR_FILE_TOO_LARGE'
  )
}

export function assertRegularFileStat(
  fileStat: Pick<Stats, 'isDirectory' | 'isFile' | 'size'>,
  filePath: string,
  maxBytes?: number,
): void {
  if (fileStat.isDirectory()) {
    throw Object.assign(
      new Error('EISDIR: illegal operation on a directory, read'),
      { code: 'EISDIR', errno: -21, syscall: 'read', path: filePath },
    )
  }
  if (!fileStat.isFile()) {
    throw makeNotRegularFileError(filePath)
  }
  if (maxBytes !== undefined && fileStat.size > maxBytes) {
    throw makeFileTooLargeError(filePath, fileStat.size, maxBytes)
  }
}

function getNonBlockingReadOpenFlags(): number {
  return fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0)
}

/**
 * SEA `btr(filePath, opts)` @278754460:
 * Open with `O_RDONLY | O_NONBLOCK`, reject directories/devices/FIFOs/sockets,
 * and read at most `maxSizedBytes` (or `MAX_UNSIZED_FILE_BYTES` for 0-byte
 * synthetic `/proc` files). Returns `null` when `opts` is omitted and the
 * opened file has non-zero `stat.size` (caller may then read normally).
 */
export async function readUnsizedFileBytes(
  filePath: string,
  opts?: {
    refusesName?: (path: string | undefined) => boolean
    maxSizedBytes?: number
  },
): Promise<Buffer | null> {
  if (opts?.refusesName?.(filePath)) {
    throw makeNotRegularFileError(filePath)
  }
  const handle = await fsOpen(filePath, getNonBlockingReadOpenFlags()).catch(
    (err: unknown) => {
      if (getErrnoCode(err) !== 'EAGAIN') throw err
      return fsOpen(filePath, 'r')
    },
  )
  try {
    const fileStat = await handle.stat().catch(() => null)
    if (fileStat !== null) {
      assertRegularFileStat(fileStat, filePath, opts?.maxSizedBytes)
      if (fileStat.size !== 0) {
        if (opts === undefined || opts.maxSizedBytes === undefined) {
          return null
        }
        const bytes = await readBoundedFromHandle(
          handle,
          opts.maxSizedBytes + 1,
          'file',
        )
        if (bytes.length > opts.maxSizedBytes) {
          throw makeFileTooLargeError(
            filePath,
            bytes.length,
            opts.maxSizedBytes,
          )
        }
        return bytes
      }
    }
    if (opts?.refusesName && getPlatform() === 'linux') {
      const fdPath = await fsReadlink(`/proc/self/fd/${handle.fd}`).catch(
        (err: unknown) => {
          const { resolvedPath, isCanonical } = safeResolvePath(
            getFsImplementation(),
            filePath,
          )
          if (isCanonical) return resolvedPath
          return isENOENT(err) ? filePath : undefined
        },
      )
      if (opts.refusesName(fdPath)) {
        throw makeNotRegularFileError(filePath)
      }
    }
    const streamBytes = await readBoundedFromHandle(
      handle,
      MAX_UNSIZED_FILE_BYTES + 8,
      'stream',
    )
    if (streamBytes.length > MAX_UNSIZED_FILE_BYTES) {
      throw makeFileTooLargeError(
        filePath,
        streamBytes.length,
        MAX_UNSIZED_FILE_BYTES,
      )
    }
    return streamBytes
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * SEA `cdi(filePath, refusesName)` @278754974:
 * Sync bounded non-blocking read for 0-byte synthetic `/proc` files.
 */
export function readUnsizedFileBytesSync(
  filePath: string,
  refusesName?: (path: string | undefined) => boolean,
): Buffer {
  if (refusesName?.(filePath)) {
    throw makeNotRegularFileError(filePath)
  }
  const fd = openSync(filePath, getNonBlockingReadOpenFlags())
  try {
    let fileStat: Stats | undefined
    try {
      fileStat = fstatSync(fd)
    } catch {
      // ignore fstat failures
    }
    if (fileStat !== undefined) {
      assertRegularFileStat(fileStat, filePath, MAX_UNSIZED_FILE_BYTES)
    }
    if (refusesName && getPlatform() === 'linux') {
      let fdPath: string | undefined
      try {
        fdPath = readlinkSync(`/proc/self/fd/${fd}`)
      } catch (err) {
        const { resolvedPath, isCanonical } = safeResolvePath(
          getFsImplementation(),
          filePath,
        )
        fdPath = isCanonical
          ? resolvedPath
          : isENOENT(err)
            ? filePath
            : undefined
      }
      if (refusesName(fdPath)) {
        throw makeNotRegularFileError(filePath)
      }
    }
    const bytes = readBoundedFromFdSync(
      fd,
      MAX_UNSIZED_FILE_BYTES + 8,
      'stream',
    )
    if (bytes.length > MAX_UNSIZED_FILE_BYTES) {
      throw makeFileTooLargeError(
        filePath,
        bytes.length,
        MAX_UNSIZED_FILE_BYTES,
      )
    }
    return bytes
  } finally {
    try {
      closeSync(fd)
    } catch {
      // ignore close errors
    }
  }
}

/**
 * Official 2.1.332 #10 (`chunk-4hb3t9hm.js` / `chunk-3bqxacbn.js`):
 * Read a text file asynchronously while protecting against named pipes (FIFOs)
 * with no writer (non-blocking open + 20s `NAMED_PIPE_WRITER_WAIT_MS` timeout).
 */
export async function readTextFileWithFifoTimeout(
  filePath: string,
  opts?: {
    writerWaitMs?: number
    maxBytes?: number
    signal?: AbortSignal
  },
): Promise<{ content: string; mtimeMs: number; totalBytes: number }> {
  const { NAMED_PIPE_WRITER_WAIT_MS, readFileInRange } = await import(
    './readFileInRange.js'
  )
  const result = await readFileInRange(
    filePath,
    0,
    undefined,
    opts?.maxBytes,
    opts?.signal,
    {
      polledPipe: {
        writerWaitMs: opts?.writerWaitMs ?? NAMED_PIPE_WRITER_WAIT_MS,
      },
    },
  )
  return {
    content: result.content,
    mtimeMs: result.mtimeMs,
    totalBytes: result.totalBytes,
  }
}

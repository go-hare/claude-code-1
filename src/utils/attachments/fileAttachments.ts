import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import type { ToolUseContext } from '../../Tool.js'
import { expandPath } from '../path.js'
import { pathInAllowedWorkingPath } from '../permissions/filesystem.js'
import { restrictedAttachmentOutsideMessage } from '../restricted.js'
import { stat, readdir } from 'fs/promises'
import { isENOENT } from '../errors.js'
import { walkPermissionPaths, getFsImplementation } from '../fsOperations.js'
import { relative, parse, normalize } from 'path'
import { getCwd } from 'src/utils/cwd.js'
import { getOriginalCwd } from 'src/bootstrap/state.js'
import { getCurrentWorktreeSession } from '../worktree/constantsAndState.js'
import {
  type FileState,
  type FileStateCache,
  cacheKeys,
  fileStateContentMatches,
  isFullEnoughFileRead,
} from '../fileStateCache.js'
import {
  getFileModificationTimeAsync,
  isFileWithinReadSizeLimit,
} from '../file.js'
async function loadFileReadToolModule() {
  return import('src/tools/FileReadTool/FileReadTool.js')
}
import { getSnippetForTwoFileDiff } from 'src/tools/FileEditTool/utils.js'
import { logError } from '../log.js'
import { getMainLoopModel } from '../model/model.js'
import { isPDFExtension } from '../pdfUtils.js'
import { getPDFPageCount } from '../pdf.js'
import { PDF_AT_MENTION_INLINE_THRESHOLD } from '../../constants/apiLimits.js'
import { getDefaultFileReadingLimits } from 'src/tools/FileReadTool/limits.js'
import { isCodeModeEnabled } from '../../services/codeMode/optIn.js'
import { shouldAttachSmallMentionedFileInCodeMode } from '../../services/codeMode/executor.js'
import { countCharInString } from '../stringUtils.js'
import { MAX_LINES_TO_READ } from 'src/tools/FileReadTool/prompt.js'
import { FileTooLargeError } from '../readFileInRange.js'
import type {
  Attachment,
  PDFReferenceAttachment,
  FileAttachment,
  CompactFileReferenceAttachment,
  AlreadyReadFileAttachment,
  AtMentionReferenceAttachment,
} from './types.js'
import {
  extractAtMentionedFiles,
  parseAtMentionedFileLines,
  isFileReadDenied,
  isSymlinkOutsideProjectWithoutReadAllow,
  filterAtMentionDirEntries,
} from './shared.js'

/**
 * Official 2.1.327 #408 (`uho = 100`): cap `@`-mention file lookups per
 * message at 100 so a prompt with thousands of `@` mentions never stalls
 * before Claude replies.
 */
export const MAX_AT_MENTION_FILES = 100

/**
 * Official Ups(): when CLAUDE_CODE_DISABLE_FILE_MENTIONS is set, do not read
 * or attach `@`-mentioned file contents; emit an `at_mention_reference` with
 * just the paths so the model can read them with its file tools.
 */
export function processDisabledFileMentions(input: string): Attachment[] {
  const allFiles = extractAtMentionedFiles(input)
  if (allFiles.length === 0) return []
  const files = allFiles.slice(0, MAX_AT_MENTION_FILES)
  if (allFiles.length > MAX_AT_MENTION_FILES) {
    logEvent('tengu_at_mention_unreported', {
      mention_type:
        'file' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      count: allFiles.length - MAX_AT_MENTION_FILES,
    })
  }
  return [
    {
      type: 'at_mention_reference',
      mentions: files,
    },
  ]
}

/**
 * Official 2.1.332 #48 (`wue`): binary/media extensions that should not be
 * reported as oversized text files when their first 2,000 lines exceed the
 * read limit.
 */
const BINARY_ATTACHMENT_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.bmp',
  '.ico',
  '.webp',
  '.tiff',
  '.tif',
  '.heic',
  '.heif',
  '.avif',
  '.psd',
  '.ai',
  '.eps',
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.webm',
  '.wmv',
  '.flv',
  '.m4v',
  '.mpeg',
  '.mpg',
  '.mp3',
  '.wav',
  '.ogg',
  '.flac',
  '.aac',
  '.m4a',
  '.wma',
  '.aiff',
  '.opus',
  '.zip',
  '.tar',
  '.gz',
  '.bz2',
  '.7z',
  '.rar',
  '.xz',
  '.z',
  '.tgz',
  '.iso',
  '.zst',
  '.lz4',
  '.whl',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.o',
  '.a',
  '.obj',
  '.lib',
  '.app',
  '.msi',
  '.deb',
  '.rpm',
  '.dmg',
  '.apk',
  '.pdf',
  '.doc',
  '.docx',
  '.docm',
  '.dotx',
  '.dotm',
  '.xls',
  '.xlsx',
  '.xlsm',
  '.xlsb',
  '.xltx',
  '.xltm',
  '.ppt',
  '.pptx',
  '.pptm',
  '.ppsx',
  '.ppsm',
  '.potx',
  '.potm',
  '.odt',
  '.ods',
  '.odp',
  '.numbers',
  '.epub',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
  '.eot',
  '.pyc',
  '.pyo',
  '.class',
  '.jar',
  '.war',
  '.ear',
  '.node',
  '.wasm',
  '.rlib',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.mdb',
  '.idx',
  '.parquet',
  '.feather',
  '.npy',
  '.npz',
  '.pickle',
  '.sketch',
  '.fig',
  '.xd',
  '.blend',
  '.3ds',
  '.max',
  '.swf',
  '.fla',
  '.lockb',
  '.dat',
  '.data',
])

function isBinaryOrNotebookAttachmentPath(filePath: string): boolean {
  const ext = parse(filePath).ext.toLowerCase()
  return ext === '.ipynb' || BINARY_ATTACHMENT_EXTENSIONS.has(ext)
}

/**
 * Official 2.1.333 #228 (`rn` in `getAttachments` / `R7o`):
 * In Claude Desktop's Code tab (outside a worktree/remote session) and in VS Code,
 * relative `@`-mentions resolve against `getOriginalCwd()` rather than the
 * post-`cd` shell `getCwd()`.
 */
const CLAUDE_DESKTOP_ENTRYPOINTS = new Set([
  'claude-desktop',
  'claude-desktop-3p',
  'local-agent',
])

export function resolveAtMentionBaseDir(
  toolUseContext: Pick<ToolUseContext, 'agentId'>,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (toolUseContext.agentId) return undefined
  const isVsCode =
    env.CLAUDE_CODE_ENTRYPOINT === 'claude-vscode' && !env.CLAUDECODE
  const isDesktopCodeTab =
    env.CLAUDE_CODE_ENTRYPOINT !== undefined &&
    CLAUDE_DESKTOP_ENTRYPOINTS.has(env.CLAUDE_CODE_ENTRYPOINT) &&
    !env.CLAUDE_CODE_REMOTE_SESSION_ID &&
    getCurrentWorktreeSession() === null
  if (isVsCode || isDesktopCodeTab) {
    return getOriginalCwd() || undefined
  }
  return undefined
}

export async function processAtMentionedFiles(
  input: string,
  toolUseContext: ToolUseContext,
  baseDir?: string,
): Promise<Attachment[]> {
  const allFiles = extractAtMentionedFiles(input)
  if (allFiles.length === 0) return []
  if (allFiles.length > MAX_AT_MENTION_FILES) {
    logEvent('tengu_at_mention_unreported', {
      mention_type:
        'file' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      count: allFiles.length - MAX_AT_MENTION_FILES,
    })
  }
  const files = allFiles.slice(0, MAX_AT_MENTION_FILES)
  const resolvedBaseDir = baseDir ?? resolveAtMentionBaseDir(toolUseContext)

  const appState = toolUseContext.getAppState()
  const results = await Promise.all(
    files.map(async file => {
      try {
        const { filename, lineStart, lineEnd } = parseAtMentionedFileLines(file)
        const effectiveBaseDir =
          normalize(filename.trim()).split(/[\\/]/)[0] === '..'
            ? undefined
            : resolvedBaseDir
        const absoluteFilename = expandPath(filename, effectiveBaseDir)

        if (
          isFileReadDenied(absoluteFilename, appState.toolPermissionContext)
        ) {
          return null
        }
        // official Wdt @183550610 + SEA #48 qps landing/symlink check
        if (
          appState.toolPermissionContext.restricted &&
          !pathInAllowedWorkingPath(
            absoluteFilename,
            appState.toolPermissionContext,
          )
        ) {
          logEvent('tengu_at_mention_extracting_filename_error', {
            reason: restrictedAttachmentOutsideMessage(file),
          } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
          return null
        }

        // #228: stat before walkPermissionPaths so @-words that name no file
        // (ENOENT/ENOTDIR) return null instead of a spurious `unread: "unexamined"`
        // when a Read deny rule is set and cwd is under a symlink.
        let stats: Awaited<ReturnType<typeof stat>> | undefined
        try {
          stats = await stat(absoluteFilename)
        } catch (statError) {
          if (isENOENT(statError)) {
            return null
          }
          // Non-ENOENT errors (e.g. EACCES, ELOOP) fall through to
          // walkPermissionPaths so unexamined/denied paths are handled properly.
        }

        const walked = walkPermissionPaths(absoluteFilename)
        if (walked.unresolved) {
          logEvent('tengu_at_mention_extracting_filename_error', {
            reason: 'landing_unsettled',
          } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
          return {
            type: 'at_mention_reference' as const,
            mentions: [filename],
            unread: 'unexamined' as const,
          }
        }
        if (
          walked.paths.some(
            p =>
              isFileReadDenied(p, appState.toolPermissionContext) ||
              (appState.toolPermissionContext.restricted &&
                !pathInAllowedWorkingPath(p, appState.toolPermissionContext)),
          )
        ) {
          logEvent('tengu_at_mention_extracting_filename_error', {
            reason: 'denied_at_landing',
          } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
          return null
        }
        // Official 2.1.354 (#134): leave out symlinks that lead outside the
        // project unless a `Read` allow rule covers the resolved target file.
        if (
          isSymlinkOutsideProjectWithoutReadAllow(
            absoluteFilename,
            walked.paths,
            appState.toolPermissionContext,
          )
        ) {
          logEvent('tengu_at_mention_extracting_filename_error', {
            reason: 'symlink_outside_project',
          } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
          return null
        }

        // Check if it's a directory
        if (stats?.isDirectory()) {
          try {
            const entries = await readdir(absoluteFilename, {
              withFileTypes: true,
            })
            const names = filterAtMentionDirEntries(
              entries,
              absoluteFilename,
              appState.toolPermissionContext,
            )
            const stdout = names.join('\n')
            logEvent('tengu_at_mention_extracting_directory_success', {})

            return {
              type: 'directory' as const,
              path: absoluteFilename,
              content: stdout,
              displayPath: relative(getCwd(), absoluteFilename),
            }
          } catch {
            return null
          }
        }

        return await generateFileAttachment(
          absoluteFilename,
          toolUseContext,
          'tengu_at_mention_extracting_filename_success',
          'tengu_at_mention_extracting_filename_error',
          'at-mention',
          {
            offset: lineStart,
            limit: lineEnd && lineStart ? lineEnd - lineStart + 1 : undefined,
          },
        )
      } catch {
        logEvent('tengu_at_mention_extracting_filename_error', {})
      }
    }),
  )
  return results.filter(Boolean) as Attachment[]
}

/** densable dmr (@190649200) — 16KB total snippet budget across changed files. */
const MAX_CHANGED_FILE_SNIPPET_BYTES = 16384

function markContentNotInModelContext(
  readFileState: FileStateCache,
  filename: string,
): void {
  const entry = readFileState.get(filename)
  if (!entry) return
  readFileState.set(filename, { ...entry, contentNotInModelContext: true })
}

/**
 * Official 2.1.327 (#413): mark a `readFileState` entry refreshed by
 * `getChangedFiles` behind the model's back so `clearForCompaction()` does not
 * retain it as if the model had explicitly read the new file contents.
 */
function markRefreshedBehindModel(
  readFileState: FileStateCache,
  filename: string,
): void {
  const entry = readFileState.get(filename)
  if (!entry) return
  readFileState.set(filename, { ...entry, refreshedBehindModel: true })
}

/**
 * Official 2.1.336 #193 (`chunk-872997pb.js@5665500` `BYt`, `_6o`, `TNd`):
 * - `changedFilesResumeOrder` (`BYt`): orders any paths left unexamined from a
 *   prior aborted `getChangedFiles` pass to the front of the next pass.
 * - `raceWithAbortAndTrackReadUnderWay` (`_6o`): races stat / FileReadTool I/O
 *   against `signal`; on abort, records the still-running promise via
 *   `readFileState.noteReadUnderWay` so slow/network drives never stall prompt
 *   start or spawn duplicate concurrent reads.
 * - `fastPreCheckFileUnchanged` (`TNd`): quick size/mtime check before invoking
 *   `FileReadTool.call` on large externally modified files.
 */
const changedFilesResumeOrder = new WeakMap<FileStateCache, string[]>()

export function raceWithAbortAndTrackReadUnderWay<T>(
  signal: AbortSignal | undefined,
  promise: Promise<T>,
  readFileState: FileStateCache,
  normalizedPath: string,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (!signal) {
    return promise.then(value => ({ aborted: false as const, value }))
  }
  if (signal.aborted) {
    readFileState.noteReadUnderWay(
      normalizedPath,
      promise.then(
        () => undefined,
        () => undefined,
      ),
    )
    return Promise.resolve({ aborted: true as const })
  }
  return new Promise<{ aborted: true } | { aborted: false; value: T }>(
    (resolve, reject) => {
      const onAbort = () => {
        readFileState.noteReadUnderWay(
          normalizedPath,
          promise.then(
            () => undefined,
            () => undefined,
          ),
        )
        resolve({ aborted: true as const })
      }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        value => {
          signal.removeEventListener('abort', onAbort)
          resolve({ aborted: false as const, value })
        },
        err => {
          signal.removeEventListener('abort', onAbort)
          if (signal.aborted) {
            resolve({ aborted: true as const })
          } else {
            reject(err)
          }
        },
      )
    },
  )
}

export function orderChangedFilePathsWithResumeQueue(
  readFileState: FileStateCache,
  filePaths: readonly string[],
): string[] {
  const prior = changedFilesResumeOrder.get(readFileState)
  if (!prior || prior.length === 0) return [...filePaths]
  changedFilesResumeOrder.delete(readFileState)
  const currentSet = new Set(filePaths)
  const prioritized = prior.filter(p => currentSet.has(p))
  const prioritizedSet = new Set(prioritized)
  return [...prioritized, ...filePaths.filter(p => !prioritizedSet.has(p))]
}

export async function getChangedFiles(
  toolUseContext: ToolUseContext,
): Promise<Attachment[]> {
  const rawFilePaths = cacheKeys(toolUseContext.readFileState)
  if (rawFilePaths.length === 0) return []

  const filePaths = orderChangedFilePathsWithResumeQueue(
    toolUseContext.readFileState,
    rawFilePaths,
  )
  const signal = toolUseContext.abortController?.signal
  const appState = toolUseContext.getAppState()
  const unexamined: string[] = []
  const results = await Promise.all(
    filePaths.map(async filePath => {
      if (signal?.aborted) {
        unexamined.push(filePath)
        return null
      }
      const fileState = toolUseContext.readFileState.get(filePath)
      if (!fileState) return null

      // TODO: Implement offset/limit support for changed files
      if (fileState.offset !== undefined || fileState.limit !== undefined) {
        return null
      }

      const normalizedPath = expandPath(filePath)
      // Official 2.1.336 #193: skip paths whose slow/aborted read is still in flight
      if (toolUseContext.readFileState.hasReadUnderWay(normalizedPath)) {
        return null
      }

      // Check if file has a deny rule configured
      if (isFileReadDenied(normalizedPath, appState.toolPermissionContext)) {
        return null
      }

      try {
        const mtimeRace = await raceWithAbortAndTrackReadUnderWay(
          signal,
          getFileModificationTimeAsync(normalizedPath),
          toolUseContext.readFileState,
          normalizedPath,
        )
        if (mtimeRace.aborted) {
          unexamined.push(filePath)
          return null
        }
        const mtime = mtimeRace.value
        if (mtime <= fileState.timestamp) {
          return null
        }

        const { FileReadTool, readImageWithTokenBudget } =
          await loadFileReadToolModule()
        const fileInput = { file_path: normalizedPath }

        // Validate file path is valid
        const isValid = await FileReadTool.validateInput(
          fileInput,
          toolUseContext,
        )
        if (!isValid.result) {
          return null
        }

        const callRace = await raceWithAbortAndTrackReadUnderWay(
          signal,
          FileReadTool.call(fileInput, toolUseContext),
          toolUseContext.readFileState,
          normalizedPath,
        )
        if (callRace.aborted) {
          unexamined.push(filePath)
          return null
        }
        const result = callRace.value
        // Extract only the changed section
        if (result.data.type === 'text') {
          // 2.1.323 #1982 (SEA `_5(Xe, ln.data.file.content)`): compare by
          // contentHash before treating a hash-only (>4 KiB) entry as modified
          // or computing an expensive full diff on a touched-but-unchanged file.
          if (fileStateContentMatches(fileState, result.data.file.content)) {
            if (
              fileState.contentNotInModelContext &&
              fileState.content === ''
            ) {
              markContentNotInModelContext(
                toolUseContext.readFileState,
                normalizedPath,
              )
            }
            return null
          }

          if (fileState.content === '' && (fileState.contentLength ?? 0) > 0) {
            markContentNotInModelContext(
              toolUseContext.readFileState,
              normalizedPath,
            )
            markRefreshedBehindModel(
              toolUseContext.readFileState,
              normalizedPath,
            )
            return {
              type: 'edited_text_file' as const,
              filename: normalizedPath,
              snippet: '',
            }
          }

          const snippet = getSnippetForTwoFileDiff(
            fileState.content,
            result.data.file.content,
          )

          // File was touched but not modified
          if (snippet === '') {
            return null
          }

          markRefreshedBehindModel(toolUseContext.readFileState, normalizedPath)

          const updatedState = toolUseContext.readFileState.get(normalizedPath)
          const readBaseline = (
            updatedState as { readBaseline?: unknown } | undefined
          )?.readBaseline
          const rereadEntry =
            updatedState?.contentHash !== undefined &&
            updatedState.contentLength !== undefined &&
            updatedState.offset === 1 &&
            updatedState.limit === undefined
              ? {
                  timestamp: updatedState.timestamp,
                  contentHash: updatedState.contentHash,
                  contentLength: updatedState.contentLength,
                  ...(updatedState.isPartialView
                    ? { isPartialView: true as const }
                    : {}),
                  ...(readBaseline ? { readBaseline } : {}),
                }
              : undefined

          return {
            type: 'edited_text_file' as const,
            filename: normalizedPath,
            snippet,
            ...(rereadEntry ? { rereadEntry } : {}),
          }
        }

        // For non-text files (images), apply the same token limit logic as FileReadTool
        if (result.data.type === 'image') {
          markRefreshedBehindModel(toolUseContext.readFileState, normalizedPath)
          try {
            const data = await readImageWithTokenBudget(normalizedPath)
            return {
              type: 'edited_image_file' as const,
              filename: normalizedPath,
              content: data,
            }
          } catch (compressionError) {
            logError(compressionError)
            logEvent('tengu_watched_file_compression_failed', {
              file: normalizedPath,
            } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
            return null
          }
        }

        // notebook / pdf / parts — no diff representation; explicitly
        // null so the map callback has no implicit-undefined path.
        return null
      } catch (err) {
        // Evict ONLY on ENOENT (file truly deleted). Transient stat
        // failures — atomic-save races (editor writes tmp→rename and
        // stat hits the gap), EACCES churn, network-FS hiccups — must
        // NOT evict, or the next Edit fails code-6 even though the
        // file still exists and the model just read it. VS Code
        // auto-save/format-on-save hits this race especially often.
        // See regression analysis on PR #18525.
        if (isENOENT(err)) {
          toolUseContext.readFileState.delete(filePath)
        }
        return null
      }
    }),
  )
  if (unexamined.length > 0) {
    changedFilesResumeOrder.set(toolUseContext.readFileState, unexamined)
  }
  const nonNull = results.filter(result => result != null) as Attachment[]
  let totalSnippetBytes = 0
  for (const item of nonNull) {
    if (item.type !== 'edited_text_file') continue
    if (totalSnippetBytes >= MAX_CHANGED_FILE_SNIPPET_BYTES) {
      item.snippet = ''
      markContentNotInModelContext(toolUseContext.readFileState, item.filename)
    } else {
      totalSnippetBytes += item.snippet.length
    }
  }
  return nonNull
}

/**
 * Generates a file attachment by reading a file with proper validation and truncation.
 * This is the core file reading logic shared between @-mentioned files and post-compact restoration.
 *
 * @param filename The absolute path to the file to read
 * @param toolUseContext The tool use context for calling FileReadTool
 * @param options Optional configuration for file reading
 * @returns A new_file attachment or null if the file couldn't be read
 */
const CLAUDE_3_PDF_UNSUPPORTED_PREFIXES = [
  'claude-3-opus',
  'claude-3-sonnet',
  'claude-3-haiku',
]

function modelSupportsWholePdf(model?: string): boolean {
  const lower = (model ?? getMainLoopModel()).toLowerCase()
  return !CLAUDE_3_PDF_UNSUPPORTED_PREFIXES.some(prefix =>
    lower.includes(prefix),
  )
}

/**
 * Check if a PDF file should be represented as a lightweight reference
 * instead of being inlined. Returns a PDFReferenceAttachment for large PDFs
 * (more than PDF_AT_MENTION_INLINE_THRESHOLD pages) or when the model only
 * reads PDFs by page (Claude 3 models), or null otherwise.
 */
export async function tryGetPDFReference(
  filename: string,
  model?: string,
): Promise<PDFReferenceAttachment | null> {
  const ext = parse(filename).ext.toLowerCase()
  if (!isPDFExtension(ext)) {
    return null
  }
  try {
    const [stats, pageCount] = await Promise.all([
      getFsImplementation().stat(filename),
      getPDFPageCount(filename),
    ])
    // Use page count if available, otherwise fall back to size heuristic (~100KB per page)
    const effectivePageCount = pageCount ?? Math.ceil(stats.size / (100 * 1024))
    const overThreshold = effectivePageCount > PDF_AT_MENTION_INLINE_THRESHOLD
    const modelReadsByPage = !modelSupportsWholePdf(model)
    const wholeRefusedByModel = !overThreshold && modelReadsByPage
    if (overThreshold || wholeRefusedByModel) {
      logEvent('tengu_pdf_reference_attachment', {
        pageCount: effectivePageCount,
        fileSize: stats.size,
        hadPdfinfo: pageCount !== null,
        ...(wholeRefusedByModel && { wholeRefusedByModel }),
        ...(modelReadsByPage && { modelReadsByPage }),
      } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
      return {
        type: 'pdf_reference',
        filename,
        pageCount: effectivePageCount,
        fileSize: stats.size,
        displayPath: relative(getCwd(), filename),
        ...(wholeRefusedByModel && { wholeRefusedByModel }),
        ...(modelReadsByPage && { modelReadsByPage }),
      }
    }
  } catch {
    // If we can't stat the file, return null to proceed with normal reading
  }
  return null
}

/**
 * Official 2.1.353 (#164): when an `@`-mention requests only a subset of lines
 * of a file (`offset > 1` or `limit` covering fewer than `totalLines`), do NOT
 * let that partial read overwrite a prior full-file `readFileState` entry's
 * mtime/content (which would hide edits the user saved to OTHER lines of a
 * small file). When there was no prior full read, mark the entry
 * `isPartialView: true` so Edit/Write require a full Read first.
 */
export function preserveReadFileStateAfterPartialAtMention(
  readFileState: FileStateCache,
  filename: string,
  priorState: FileState | undefined,
  readResult: {
    type?: string
    file?: unknown
  },
  requestedRange: { offset?: number; limit?: number },
): void {
  const requestedPartial =
    (requestedRange.offset !== undefined && requestedRange.offset > 1) ||
    requestedRange.limit !== undefined
  if (!requestedPartial) return
  const textFile =
    readResult.type === 'text' &&
    readResult.file !== null &&
    typeof readResult.file === 'object'
      ? (readResult.file as {
          startLine?: number
          numLines?: number
          totalLines?: number
        })
      : undefined
  const coveredFullFile =
    textFile !== undefined &&
    (textFile.startLine ?? 1) <= 1 &&
    textFile.numLines !== undefined &&
    textFile.totalLines !== undefined &&
    textFile.numLines >= textFile.totalLines
  if (coveredFullFile) return

  if (
    priorState &&
    !priorState.isPartialView &&
    isFullEnoughFileRead(priorState)
  ) {
    // Keep the prior full-file read entry (and its original timestamp/content)
    // so any external edit made to lines outside the @-mention range still
    // trips the stale-file guard on the next Edit/Write.
    readFileState.set(filename, priorState)
    return
  }

  const latest = readFileState.get(filename)
  if (latest && !latest.isPartialView) {
    readFileState.set(filename, { ...latest, isPartialView: true })
  }
}

export async function generateFileAttachment(
  filename: string,
  toolUseContext: ToolUseContext,
  successEventName: string,
  errorEventName: string,
  mode: 'compact' | 'at-mention',
  options?: {
    offset?: number
    limit?: number
  },
): Promise<
  | FileAttachment
  | CompactFileReferenceAttachment
  | PDFReferenceAttachment
  | AlreadyReadFileAttachment
  | AtMentionReferenceAttachment
  | null
> {
  const { offset, limit } = options ?? {}

  // Check if file has a deny rule configured
  const appState = toolUseContext.getAppState()
  if (isFileReadDenied(filename, appState.toolPermissionContext)) {
    return null
  }
  // official Wdt @183550610
  if (
    appState.toolPermissionContext.restricted &&
    !pathInAllowedWorkingPath(filename, appState.toolPermissionContext)
  ) {
    return null
  }

  // Check file size before attempting to read (skip for PDFs — they have their own size/page handling below)
  if (
    mode === 'at-mention' &&
    !(await isFileWithinReadSizeLimit(
      filename,
      getDefaultFileReadingLimits().maxSizeBytes,
    ))
  ) {
    const ext = parse(filename).ext.toLowerCase()
    if (!isPDFExtension(ext)) {
      try {
        const stats = await getFsImplementation().stat(filename)
        logEvent('tengu_attachment_file_too_large', {
          size_bytes: stats.size,
          mode,
        } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
        return {
          type: 'at_mention_reference' as const,
          mentions: [filename],
          unread: 'too_large' as const,
          fileSize: stats.size,
          displayPath: relative(getCwd(), filename),
        }
      } catch {
        // If we can't stat the file, proceed with normal reading (will fail later if file doesn't exist)
      }
    }
  }

  // For large PDFs on @ mention, return a lightweight reference instead of inlining
  if (mode === 'at-mention') {
    const pdfRef = await tryGetPDFReference(
      filename,
      toolUseContext.options.mainLoopModel,
    )
    if (pdfRef) {
      return pdfRef
    }
  }

  // densable Eio: at-mention already_read only when H1e/HOe full-enough cache
  // entry still matches mtime. Partial/offset / contentNotInModelContext /
  // empty-but-nonzero contentLength must re-read so @-mention is not empty
  // after file-modifying hooks or tools.
  // Official 2.1.328 #580: in Code Mode, small `@`-mentioned files previously
  // read/written by a script must still be attached rather than skipped as
  // `already_read_file`.
  const existingFileState = toolUseContext.readFileState.get(filename)
  const codeModeActive = isCodeModeEnabled()
  const isSmallExistingFile =
    existingFileState !== undefined &&
    existingFileState.content.length <=
      getDefaultFileReadingLimits().maxSizeBytes
  const forceAttachInCodeMode =
    existingFileState !== undefined &&
    codeModeActive &&
    shouldAttachSmallMentionedFileInCodeMode({
      isCodeMode: true,
      isSmallFile: isSmallExistingFile,
      previouslyTouchedByScript: true,
    })
  if (existingFileState && mode === 'at-mention' && !forceAttachInCodeMode) {
    // densable: H1e(l) && (l.content !== "" || (l.contentLength ?? 0) === 0)
    const fullEnough =
      isFullEnoughFileRead(existingFileState) &&
      (existingFileState.content !== '' ||
        (existingFileState.contentLength ?? 0) === 0)
    try {
      if (
        fullEnough &&
        (await getFileModificationTimeAsync(filename)) ===
          existingFileState.timestamp
      ) {
        logEvent(successEventName, {})
        return {
          type: 'already_read_file',
          filename,
          displayPath: relative(getCwd(), filename),
          content: {
            type: 'text',
            file: {
              filePath: filename,
              content: existingFileState.content,
              numLines: countCharInString(existingFileState.content, '\n') + 1,
              startLine: offset ?? 1,
              totalLines:
                countCharInString(existingFileState.content, '\n') + 1,
            },
          },
        }
      }
    } catch {
      // If we can't stat the file, proceed with normal reading
    }
  }

  try {
    const fileInput = {
      file_path: filename,
      offset,
      limit,
    }

    async function readTruncatedFile(): Promise<
      | FileAttachment
      | CompactFileReferenceAttachment
      | AlreadyReadFileAttachment
      | AtMentionReferenceAttachment
      | null
    > {
      if (mode === 'compact') {
        return {
          type: 'compact_file_reference',
          filename,
          displayPath: relative(getCwd(), filename),
        }
      }

      // Check deny rules before reading truncated file
      const appState = toolUseContext.getAppState()
      if (isFileReadDenied(filename, appState.toolPermissionContext)) {
        return null
      }

      try {
        // Read only the first MAX_LINES_TO_READ lines for files that are too large
        const { FileReadTool, MaxFileReadTokenExceededError } =
          await loadFileReadToolModule()
        const truncatedInput = {
          file_path: filename,
          offset: offset ?? 1,
          limit: MAX_LINES_TO_READ,
        }
        const result = await FileReadTool.call(truncatedInput, toolUseContext)
        logEvent(successEventName, {})

        return {
          type: 'file' as const,
          filename,
          content: result.data,
          truncated: true,
          displayPath: relative(getCwd(), filename),
        }
      } catch (err) {
        // Official 2.1.332 #48: if even the first 2,000 lines of an @-mentioned
        // text file with an extension exceed the read limit, tell Claude its size
        // and how to read it instead of silently dropping it.
        if (
          mode === 'at-mention' &&
          (err instanceof MaxFileReadTokenExceededError ||
            err instanceof FileTooLargeError) &&
          parse(filename).ext !== '' &&
          !isBinaryOrNotebookAttachmentPath(filename)
        ) {
          try {
            const stats = await getFsImplementation().stat(filename)
            logEvent('tengu_attachment_file_too_large', {
              size_bytes: stats.size,
              mode,
            } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
            return {
              type: 'at_mention_reference' as const,
              mentions: [filename],
              unread: 'too_large' as const,
              fileSize: stats.size,
              displayPath: relative(getCwd(), filename),
            }
          } catch {
            // If stat fails, fall through to error log + null
          }
        }
        logEvent(errorEventName, {})
        return null
      }
    }

    const { FileReadTool, MaxFileReadTokenExceededError } =
      await loadFileReadToolModule()
    // Validate file path is valid
    const isValid = await FileReadTool.validateInput(fileInput, toolUseContext)
    if (!isValid.result) {
      return null
    }

    try {
      const priorAtMentionState =
        mode === 'at-mention'
          ? toolUseContext.readFileState.get(filename)
          : undefined
      const result = await FileReadTool.call(fileInput, toolUseContext)
      if (mode === 'at-mention') {
        preserveReadFileStateAfterPartialAtMention(
          toolUseContext.readFileState,
          filename,
          priorAtMentionState,
          result.data,
          { offset, limit },
        )
      }
      // #1595: file_unchanged stub removed; token-cap auto-page first page still routes through truncated path
      if (
        result.data.type === 'text' &&
        result.data.file.truncatedByTokenCap === true
      ) {
        return await readTruncatedFile()
      }
      logEvent(successEventName, {})
      return {
        type: 'file',
        filename,
        content: result.data,
        displayPath: relative(getCwd(), filename),
      }
    } catch (error) {
      if (
        error instanceof MaxFileReadTokenExceededError ||
        error instanceof FileTooLargeError
      ) {
        return await readTruncatedFile()
      }
      throw error
    }
  } catch {
    logEvent(errorEventName, {})
    return null
  }
}

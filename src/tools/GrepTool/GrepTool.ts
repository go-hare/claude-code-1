import { isAbsolute, join, relative, sep } from 'path'
import { z } from 'zod/v4'
import {
  buildTool,
  isNativeToolDisabledInThisProcess,
  type ToolDef,
  type ToolDeps,
  type ToolResult,
  type ValidationResult,
} from 'src/Tool.js'
import { isInterruptAbortReason } from 'src/utils/abortController.js'
import { getCwd } from 'src/utils/cwd.js'
import { isENOENT } from 'src/utils/errors.js'
import { FILE_NOT_FOUND_CWD_NOTE, suggestPathUnderCwd } from 'src/utils/file.js'
import { getFsImplementation } from 'src/utils/fsOperations.js'
import { lazySchema } from 'src/utils/lazySchema.js'
import { expandPath, toRelativePath } from 'src/utils/path.js'
import { remoteHostForwardRefusal } from 'src/services/tools/remoteToolHost.js'
import {
  checkReadPermissionForTool,
  getFileReadIgnorePatterns,
} from 'src/utils/permissions/filesystem.js'
import {
  noteApprovedFileToolPath,
  takeApprovedFileToolPath,
} from 'src/utils/fileToolApprovedOpen.js'
import { getPlatform } from 'src/utils/platform.js'
import {
  compileReadDenyRgGlobs,
  filterReadDeniedPathsChunked,
  getMacosContainerExclusionGlobs,
  getMacosContainersDescriptionNote,
  getRipgrepNoFollowAnyArgs,
  normalizeLeadingDotSlashGlob,
  openSearchRoot,
  readDenyPatternsNeedPerResultCheck,
  type SearchRoot,
} from 'src/utils/searchRootGuard.js'
import type { PermissionDecision } from 'src/utils/permissions/PermissionResult.js'
import { matchWildcardPattern } from 'src/utils/permissions/shellRuleMatching.js'
import { getGlobExclusionsForPluginCache } from 'src/utils/plugins/orphanedPluginFilter.js'
import { ripGrep, RipgrepTimeoutError } from 'src/utils/ripgrep.js'
import { semanticBoolean } from 'src/utils/semanticBoolean.js'
import { semanticNumber } from 'src/utils/semanticNumber.js'
import { plural } from 'src/utils/stringUtils.js'
import { isSafeGlobPattern } from 'src/utils/settings/validation.js'
import {
  bindTaskOutputForRead,
  isTaskOutputFilePath,
  taskOutputDirExclusions,
} from 'src/utils/task/diskOutput.js'
import { GREP_TOOL_NAME, getDescription } from './prompt.js'
import {
  getToolUseSummary,
  renderToolResultMessage,
  renderToolUseErrorMessage,
  renderToolUseMessage,
} from './UI.js'

const inputSchema = lazySchema(() =>
  z.strictObject({
    pattern: z
      .string()
      .describe(
        'The regular expression pattern to search for in file contents',
      ),
    path: z
      .string()
      .optional()
      .describe(
        'File or directory to search in (rg PATH). Defaults to current working directory.',
      ),
    glob: z
      .string()
      .optional()
      .describe(
        'Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}") - maps to rg --glob',
      ),
    output_mode: z
      .enum(['content', 'files_with_matches', 'count'])
      .optional()
      .describe(
        'Output mode: "content" shows matching lines (supports -A/-B/-C context, -n line numbers, head_limit), "files_with_matches" shows file paths (supports head_limit), "count" shows match counts (supports head_limit). Defaults to "files_with_matches".',
      ),
    '-B': semanticNumber(z.number().optional()).describe(
      'Number of lines to show before each match (rg -B). Requires output_mode: "content", ignored otherwise.',
    ),
    '-A': semanticNumber(z.number().optional()).describe(
      'Number of lines to show after each match (rg -A). Requires output_mode: "content", ignored otherwise.',
    ),
    '-C': semanticNumber(z.number().optional()).describe('Alias for context.'),
    context: semanticNumber(z.number().optional()).describe(
      'Number of lines to show before and after each match (rg -C). Requires output_mode: "content", ignored otherwise.',
    ),
    '-n': semanticBoolean(z.boolean().optional()).describe(
      'Show line numbers in output (rg -n). Requires output_mode: "content", ignored otherwise. Defaults to true.',
    ),
    '-i': semanticBoolean(z.boolean().optional()).describe(
      'Case insensitive search (rg -i)',
    ),
    '-o': semanticBoolean(z.boolean().optional()).describe(
      'Print only the matched (non-empty) parts of each matching line, one match per output line (rg -o / --only-matching). Requires output_mode: "content", ignored otherwise. Defaults to false.',
    ),
    type: z
      .string()
      .optional()
      .describe(
        'File type to search (rg --type). Common types: js, py, rust, go, java, etc. More efficient than glob for standard file types.',
      ),
    head_limit: semanticNumber(z.number().optional()).describe(
      'Limit output to first N lines/entries, equivalent to "| head -N". Works across all output modes: content (limits output lines), files_with_matches (limits file paths), count (limits count entries). Defaults to 250 when unspecified. Pass 0 for unlimited (use sparingly — large result sets waste context).',
    ),
    offset: semanticNumber(z.number().optional()).describe(
      'Skip first N lines/entries before applying head_limit, equivalent to "| tail -n +N | head -N". Works across all output modes. Defaults to 0.',
    ),
    multiline: semanticBoolean(z.boolean().optional()).describe(
      'Enable multiline mode where . matches newlines and patterns can span lines (rg -U --multiline-dotall). Default: false.',
    ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

// Version control system directories to exclude from searches
// These are excluded automatically because they create noise in search results
const VCS_DIRECTORIES_TO_EXCLUDE = [
  '.git',
  '.svn',
  '.hg',
  '.bzr',
  '.jj',
  '.sl',
] as const

// Default cap on grep results when head_limit is unspecified. Unbounded content-mode
// greps can fill up to the 20KB persist threshold (~6-24K tokens/grep-heavy session).
// 250 is generous enough for exploratory searches while preventing context bloat.
// Pass head_limit=0 explicitly for unlimited.
const DEFAULT_HEAD_LIMIT = 250

function applyHeadLimit<T>(
  items: T[],
  limit: number | undefined,
  offset: number = 0,
): { items: T[]; appliedLimit: number | undefined } {
  // Explicit 0 = unlimited escape hatch
  if (limit === 0) {
    return { items: items.slice(offset), appliedLimit: undefined }
  }
  const effectiveLimit = limit ?? DEFAULT_HEAD_LIMIT
  const sliced = items.slice(offset, offset + effectiveLimit)
  // Only report appliedLimit when truncation actually occurred, so the model
  // knows there may be more results and can paginate with offset.
  const wasTruncated = items.length - offset > effectiveLimit
  return {
    items: sliced,
    appliedLimit: wasTruncated ? effectiveLimit : undefined,
  }
}

// Format limit/offset information for display in tool results.
// appliedLimit is only set when truncation actually occurred (see applyHeadLimit),
// so it may be undefined even when appliedOffset is set — build parts conditionally
// to avoid "limit: undefined" appearing in user-visible output.
function formatLimitInfo(
  appliedLimit: number | undefined,
  appliedOffset: number | undefined,
): string {
  const parts: string[] = []
  if (appliedLimit !== undefined) parts.push(`limit: ${appliedLimit}`)
  if (appliedOffset) parts.push(`offset: ${appliedOffset}`)
  return parts.join(', ')
}

export const GREP_STOPPED_BY_MESSAGE_EMPTY =
  'The search stopped before it finished, because a new message interrupted it. It is incomplete: no results are shown, but matches may exist.'
export const GREP_STOPPED_BY_MESSAGE_PARTIAL =
  'The search stopped before it finished, because a new message interrupted it. Results are partial; more matches may exist.'

const outputSchema = lazySchema(() =>
  z.object({
    mode: z.enum(['content', 'files_with_matches', 'count']).optional(),
    numFiles: z.number(),
    filenames: z.array(z.string()),
    content: z.string().optional(),
    numLines: z.number().optional(), // For content mode
    numMatches: z.number().optional(), // For count mode
    appliedLimit: z.number().optional(), // The limit that was applied (if any)
    appliedOffset: z.number().optional(), // The offset that was applied
    stoppedByMessage: z.boolean().optional(), // Official 2.1.354 (#85): interrupted by Send now
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

type Output = z.infer<OutputSchema>

const GREP_FLAG_MODE_MAP: ReadonlyArray<
  readonly [string, string, 'files_with_matches' | 'count']
> = [
  ['-l', 'flag_l', 'files_with_matches'],
  ['-c', 'flag_c', 'count'],
]

function normalizeBoolFlag(val: unknown): unknown {
  return val === 'true' ? true : val === 'false' ? false : val
}

/**
 * Official 2.1.325 `YSn` (`coerceInput` for GrepTool):
 * - `file_path` -> `path` (when `path` absent or identical)
 * - `-l` -> `output_mode: "files_with_matches"`
 * - `-c` -> `output_mode: "count"`
 * - `-r` -> dropped (Grep always searches recursively)
 */
export function coerceGrepInput(raw: unknown): {
  input: z.infer<InputSchema>
  shapeClass: string
  resultNote: string
} | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null
  }
  const next: Record<string, unknown> = { ...(raw as Record<string, unknown>) }
  const shapes: string[] = []
  const notes: string[] = []
  const filePath = next.file_path
  if (typeof filePath === 'string' && filePath !== '') {
    const noPath = !Object.hasOwn(next, 'path')
    if (noPath || next.path === filePath) {
      delete next.file_path
      next.path = filePath
      shapes.push(noPath ? 'file_path' : 'repeated_file_path')
      notes.push(
        `${GREP_TOOL_NAME}'s parameter for where to search is named \`path\`. ${noPath ? '`file_path` was read as `path`.' : '`file_path` repeated `path` and was ignored.'}`,
      )
    }
  }
  for (const [flag, shapeName, mode] of GREP_FLAG_MODE_MAP) {
    if (normalizeBoolFlag(next[flag]) !== true) continue
    const noMode = !Object.hasOwn(next, 'output_mode')
    if (noMode || next.output_mode === mode) {
      delete next[flag]
      next.output_mode = mode
      shapes.push(noMode ? shapeName : `repeated_${shapeName}`)
      notes.push(
        noMode
          ? `\`${flag}\` is not a ${GREP_TOOL_NAME} parameter and was read as \`output_mode: "${mode}"\`.`
          : `\`${flag}\` repeated \`output_mode\` and was ignored.`,
      )
    }
  }
  if (normalizeBoolFlag(next['-r']) === true) {
    delete next['-r']
    shapes.push('flag_r')
    notes.push(
      `\`-r\` was ignored: ${GREP_TOOL_NAME} always searches a directory recursively.`,
    )
  }
  return shapes.length > 0
    ? {
        input: next as z.infer<InputSchema>,
        shapeClass: shapes.join(','),
        resultNote: `Note: ${notes.join(' ')}`,
      }
    : null
}

export const GrepTool = buildTool({
  name: GREP_TOOL_NAME,
  searchHint: 'search file contents with regex (ripgrep)',
  // densable ix remoteExecution + backgrounding never
  remoteExecution: { supported: true },
  backgrounding: 'never',
  // 20K chars - tool result persistence threshold
  maxResultSizeChars: 20_000,
  strict: true,
  async description() {
    return getDescription() + getMacosContainersDescriptionNote()
  },
  userFacingName() {
    return 'Search'
  },
  getToolUseSummary,
  getActivityDescription(input) {
    const summary = getToolUseSummary(input)
    return summary ? `Searching for ${summary}` : 'Searching'
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  coerceInput: coerceGrepInput,
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly() {
    return true
  },
  toAutoClassifierInput(input) {
    return input.path ? `${input.pattern} in ${input.path}` : input.pattern
  },
  isSearchOrReadCommand() {
    return { isSearch: true, isRead: false }
  },
  getPath({ path }): string {
    if (isNativeToolDisabledInThisProcess(GREP_TOOL_NAME)) {
      return path ?? ''
    }
    return path || getCwd()
  },
  async preparePermissionMatcher({ pattern }) {
    return rulePattern => matchWildcardPattern(rulePattern, pattern)
  },
  async prompt() {
    return getDescription() + getMacosContainersDescriptionNote()
  },
  renderToolUseMessage,
  renderToolUseErrorMessage,
  renderToolResultMessage,
  // SearchResultSummary shows content (mode=content) or filenames.join.
  // numFiles/numLines/numMatches are chrome ("Found 3 files") — fine to
  // skip (under-count, not phantom). Glob reuses this via UI.tsx:65.
  extractSearchText({ mode, content, filenames }) {
    if (mode === 'content' && content) return content
    return filenames.join('\n')
  },
  mapToolResultToToolResultBlockParam(
    {
      mode = 'files_with_matches',
      numFiles,
      filenames,
      content,
      numLines: _numLines,
      numMatches,
      appliedLimit,
      appliedOffset,
      stoppedByMessage,
    },
    toolUseID,
  ) {
    if (mode === 'content') {
      const limitInfo = formatLimitInfo(appliedLimit, appliedOffset)
      if (!content && stoppedByMessage) {
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: GREP_STOPPED_BY_MESSAGE_EMPTY,
        }
      }
      const resultContent = content || 'No matches found'
      const withLimit = limitInfo
        ? `${resultContent}\n\n[Showing results with pagination = ${limitInfo}]`
        : resultContent
      const finalContent = stoppedByMessage
        ? `${GREP_STOPPED_BY_MESSAGE_PARTIAL}\n\n${withLimit}`
        : withLimit
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: finalContent,
      }
    }

    if (mode === 'count') {
      const limitInfo = formatLimitInfo(appliedLimit, appliedOffset)
      if (!content && stoppedByMessage) {
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: GREP_STOPPED_BY_MESSAGE_EMPTY,
        }
      }
      const rawContent = content || 'No matches found'
      const matches = numMatches ?? 0
      const files = numFiles ?? 0
      const summary = `\n\nFound ${matches} total ${matches === 1 ? 'occurrence' : 'occurrences'} across ${files} ${files === 1 ? 'file' : 'files'}.${limitInfo ? ` with pagination = ${limitInfo}` : ''}`
      const prefix = stoppedByMessage
        ? `${GREP_STOPPED_BY_MESSAGE_PARTIAL}\n\n`
        : ''
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: prefix + rawContent + summary,
      }
    }

    // files_with_matches mode
    const limitInfo = formatLimitInfo(appliedLimit, appliedOffset)
    if (numFiles === 0) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: stoppedByMessage
          ? GREP_STOPPED_BY_MESSAGE_EMPTY
          : 'No files found',
      }
    }
    // head_limit has already been applied in call() method, so just show all filenames
    const result = `Found ${numFiles} ${plural(numFiles, 'file')}${limitInfo ? ` ${limitInfo}` : ''}\n${filenames.join('\n')}`
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: stoppedByMessage
        ? `${GREP_STOPPED_BY_MESSAGE_PARTIAL}\n\n${result}`
        : result,
    }
  },
  create(deps: ToolDeps) {
    const getEffectiveCwd = (): string => deps.cwd?.() ?? getCwd()
    const relativizeResultPath = (
      filePath: string,
      baseCwd: string,
    ): string => {
      if (!deps.cwd) return toRelativePath(filePath)
      const rel = relative(baseCwd, filePath)
      return rel.startsWith('..') ? filePath : rel
    }
    return {
      async validateInput(input): Promise<ValidationResult> {
        // densable BT() && xd(n) — named host is not forwarded (errorCode 3)
        const hostRefusal = remoteHostForwardRefusal(input, GREP_TOOL_NAME)
        if (hostRefusal) return { ...hostRefusal, errorCode: 3 }
        // Official 2.1.326 (#122): reject malformed/pathological glob patterns
        // upfront so Grep never hangs on catastrophic backtracking or unbalanced braces.
        if (input.glob) {
          const globCheck = isSafeGlobPattern(input.glob)
          if (!globCheck.safe) {
            return {
              result: false,
              message: `Invalid glob pattern: ${globCheck.reason}`,
              errorCode: 2,
            }
          }
        }
        const { path } = input
        const fs = getFsImplementation()
        const effectiveCwd = getEffectiveCwd()
        // If path is provided, validate that it exists; otherwise also validate
        // the session's working folder (#203) so deleted CWDs report an error
        // instead of silently returning "No files found".
        if (path) {
          const absolutePath = expandPath(path, deps.cwd?.())

          // SECURITY: Skip filesystem operations for UNC paths to prevent NTLM credential leaks.
          if (
            absolutePath.startsWith('\\\\') ||
            absolutePath.startsWith('//')
          ) {
            return { result: true }
          }

          try {
            await fs.stat(absolutePath)
          } catch (e: unknown) {
            if (isENOENT(e)) {
              const cwdSuggestion = await suggestPathUnderCwd(
                absolutePath,
                deps.cwd?.(),
              )
              let message = `Path does not exist: ${path}. ${FILE_NOT_FOUND_CWD_NOTE} ${effectiveCwd}.`
              if (cwdSuggestion) {
                message += ` Did you mean ${cwdSuggestion}?`
              }
              return {
                result: false,
                message,
                errorCode: 1,
              }
            }
            throw e
          }
        } else if (
          effectiveCwd &&
          !effectiveCwd.startsWith('\\\\') &&
          !effectiveCwd.startsWith('//')
        ) {
          try {
            await fs.stat(effectiveCwd)
          } catch (e: unknown) {
            if (isENOENT(e)) {
              return {
                result: false,
                message: `Directory does not exist: ${effectiveCwd}.`,
                errorCode: 1,
              }
            }
          }
        }

        return { result: true }
      },
      async checkPermissions(input, callCtx): Promise<PermissionDecision> {
        const resolvedPath = input.path
          ? expandPath(input.path, deps.cwd?.())
          : getEffectiveCwd()
        noteApprovedFileToolPath(resolvedPath, callCtx?.toolUseId)
        const resolvedInput =
          deps.cwd && resolvedPath !== input.path
            ? { ...input, path: resolvedPath }
            : input
        return checkReadPermissionForTool(
          GrepTool,
          resolvedInput,
          deps.permissions(),
        )
      },
      async call(
        {
          pattern,
          path,
          glob,
          type,
          output_mode = 'files_with_matches',
          '-B': context_before,
          '-A': context_after,
          '-C': context_c,
          context,
          '-n': show_line_numbers = true,
          '-i': case_insensitive = false,
          '-o': only_matching = false,
          head_limit,
          offset = 0,
          multiline = false,
        },
        callCtx,
      ) {
        const effectiveCwd = getEffectiveCwd()
        const absolutePath = path
          ? expandPath(path, deps.cwd?.())
          : effectiveCwd
        const permissionContext = deps.permissions()
        const approved = takeApprovedFileToolPath(
          absolutePath,
          callCtx.toolUseId,
          'read',
        )
        const root = await openSearchRoot(absolutePath, approved)
        // Official 2.1.353 (#203): report missing session folder or non-existent
        // network/WSL path instead of silently answering "No files found".
        if (!root) {
          throw new Error(`Path does not exist: ${path ?? effectiveCwd}`)
        }
        if (absolutePath.startsWith('\\\\') || absolutePath.startsWith('//')) {
          try {
            await getFsImplementation().stat(absolutePath)
          } catch (e: unknown) {
            if (isENOENT(e)) {
              await root.close()
              throw new Error(`Path does not exist: ${path ?? effectiveCwd}`)
            }
            await root.close()
            throw e
          }
        }

        const args = [
          '--hidden',
          '--no-follow',
          ...(root ? getRipgrepNoFollowAnyArgs(root) : []),
        ]

        // Exclude VCS directories to avoid noise from version control metadata
        for (const dir of VCS_DIRECTORIES_TO_EXCLUDE) {
          args.push('--glob', `!${dir}`)
        }

        // Limit line length to prevent base64/minified content from cluttering output
        args.push('--max-columns', '500')

        // Only apply multiline flags when explicitly requested
        if (multiline) {
          args.push('-U', '--multiline-dotall')
        }

        // Add optional flags
        if (case_insensitive) {
          args.push('-i')
        }

        // Add output mode flags
        if (output_mode === 'files_with_matches') {
          args.push('-l')
        } else if (output_mode === 'count') {
          args.push('-c')
        }

        // Official 2.1.332 (#67): when `-o` is set in content mode, use `--json`
        // so submatches carry exact byte offsets (fixing non-UTF-8 line numbers,
        // multiline trailing empty lines, and empty EOF matches with no newline).
        const useJsonContent = output_mode === 'content' && only_matching
        if (output_mode === 'content') {
          args.push(useJsonContent ? '--json' : '--null', '-n')
          if (only_matching) {
            args.push('-o')
          }
        }

        // Official 2.1.332 (#67): `-C: 0` / `context: 0` must NOT suppress `-A` or `-B`.
        if (output_mode === 'content') {
          const effectiveContext = context || (context_c ?? context)
          if (effectiveContext !== undefined) {
            args.push('-C', effectiveContext.toString())
          }
          if (!effectiveContext) {
            if (context_before !== undefined) {
              args.push('-B', context_before.toString())
            }
            if (context_after !== undefined) {
              args.push('-A', context_after.toString())
            }
          }
        }

        // If pattern starts with dash, use -e flag to specify it as a pattern
        // This prevents ripgrep from interpreting it as a command-line option
        if (pattern.startsWith('-')) {
          args.push('-e', pattern)
        } else {
          args.push(pattern)
        }

        // Add type filter if specified
        if (type) {
          args.push('--type', type)
        }

        const userGlobs: string[] = []
        if (glob) {
          // Official 2.1.334 (#514): split commas outside braces/brackets (e.g.
          // `*.{ts,tsx},*.js`) and strip leading `./` relative to search root.
          for (const rawGlob of splitGrepGlobPatterns(glob)) {
            const normalizedGlob = root
              ? normalizeLeadingDotSlashGlob(rawGlob, root)
              : rawGlob
            userGlobs.push(normalizedGlob)
            args.push('--glob', normalizedGlob)
          }
        }

        let results: string[] = []
        if (root) {
          let boundTaskOutput:
            | Awaited<ReturnType<typeof bindTaskOutputForRead>>
            | undefined
          try {
            await root.recheckBeforeSpawn()
            const readDenyPatterns =
              getFileReadIgnorePatterns(permissionContext)
            for (const denyGlob of compileReadDenyRgGlobs(
              permissionContext,
              root,
            )) {
              args.push('--glob', denyGlob)
            }

            for (const exclusion of await getGlobExclusionsForPluginCache(
              absolutePath,
            )) {
              args.push('--glob', exclusion)
            }

            // Official 2.1.333 (#331): skip ~/Library/Containers and
            // ~/Library/Group Containers on macOS when searching from above them,
            // unless the user's glob explicitly names Containers.
            const globBase =
              root.relativeOutput || root.spawnCwd === root.canonical
                ? root.canonical
                : root.spawnCwd
            for (const containerExcl of getMacosContainerExclusionGlobs(
              root.canonical,
              globBase,
              userGlobs,
            )) {
              args.push('--glob', containerExcl)
            }

            const taskOutputCandidate = isTaskOutputFilePath(absolutePath)
              ? absolutePath
              : isTaskOutputFilePath(root.canonical)
                ? root.canonical
                : undefined
            if (taskOutputCandidate !== undefined) {
              boundTaskOutput = await bindTaskOutputForRead(taskOutputCandidate)
            } else {
              const taskExclusions = taskOutputDirExclusions(root.canonical)
              if (taskExclusions.includes('!**')) {
                throw new Error(
                  "Task output files are read individually: Grep (or Read) a specific task's output path rather than the tasks directory.",
                )
              }
              for (const taskExcl of taskExclusions) {
                args.push('--glob', taskExcl)
              }
            }

            results = await ripGrep(args, root.target, callCtx.signal, {
              rejectOnInputError: true,
              rejectOnPartial: true,
              cwd: root.spawnCwd,
            }).catch(err => {
              const interruptedByMessage =
                callCtx.signal.aborted &&
                isInterruptAbortReason(callCtx.signal.reason)
              if (err instanceof RipgrepTimeoutError) {
                if (err.partialResults.length > 0 || interruptedByMessage) {
                  return err.partialResults
                }
              }
              if (interruptedByMessage) {
                return []
              }
              throw err
            })

            if (useJsonContent) {
              const hasContextBreaks = [
                context,
                context_c,
                context_before,
                context_after,
              ].some(v => typeof v === 'number' && v > 0)
              results = parseGrepJsonContentLines(results, {
                contextBreaks: hasContextBreaks,
                onlyMatching: true,
                includeFilename: root.isDirectory,
              })
            }

            if (root.relativeOutput) {
              results = results.map(line =>
                absolutizeRipgrepLine(line, root, output_mode),
              )
            }

            // Official 2.1.333 (#268): chunked async Read-deny post-filter so
            // large match sets with Read deny rules never freeze the event loop.
            if (readDenyPatterns.size > 0 && root.isDirectory) {
              const checkAll =
                root.judgeEveryResult === true ||
                readDenyPatternsNeedPerResultCheck(readDenyPatterns, root)
              const linePaths = new Map<string, string>()
              const uniquePaths = new Set<string>()
              for (const line of results) {
                const extracted = extractPathFromGrepResultLine(
                  line,
                  output_mode,
                )
                if (extracted !== null) {
                  linePaths.set(line, extracted)
                  uniquePaths.add(extracted)
                }
              }
              const deniedSet = await filterReadDeniedPathsChunked(
                Array.from(uniquePaths),
                permissionContext,
                checkAll,
                callCtx.signal,
              )
              if (deniedSet.size > 0) {
                results = results.filter(line => {
                  const p = linePaths.get(line)
                  return p === undefined || !deniedSet.has(p)
                })
              }
            }
          } finally {
            await boundTaskOutput?.close()
            await root.close()
          }
        }

        const stoppedByMessage =
          callCtx.signal.aborted &&
          isInterruptAbortReason(callCtx.signal.reason)

        if (output_mode === 'content') {
          // Official 2.1.327 (#414, SEA `zns`/`mHn`): sort content results by file
          // path before paging with head_limit & offset so pages never repeat or
          // skip matches when ripgrep returns files in non-deterministic worker order.
          const hasContextBreaks = [
            context,
            context_c,
            context_before,
            context_after,
          ].some(v => typeof v === 'number' && v > 0)
          // Single-file rg output omits the filename prefix (lines start with `lineno:text`),
          // so skip file-path sorting to preserve line order.
          const sortedResults =
            root?.isDirectory === false
              ? results
              : sortGrepContentLines(results, hasContextBreaks)

          // Apply head_limit first — relativize is per-line work, so
          // avoid processing lines that will be discarded (broad patterns can
          // return 10k+ lines with head_limit keeping only ~30-100).
          const { items: limitedResults, appliedLimit } = applyHeadLimit(
            sortedResults,
            head_limit,
            offset,
          )

          const finalLines = limitedResults.map(line => {
            if (line === '--') return line
            const nulIdx = line.indexOf('\0')
            if (nulIdx < 0) {
              // Single-file rg output omits the filename prefix (`lineno:text` or `lineno-text`).
              return show_line_numbers ? line : line.replace(/^\d+[:-]/, '')
            }
            const filePath = line.substring(0, nulIdx)
            const rest = line.substring(nulIdx + 1)
            const lineNoMatch = /^(\d+)([:-])/.exec(rest)
            const sep = lineNoMatch?.[2] ?? ':'
            const formattedRest =
              show_line_numbers || lineNoMatch === null
                ? rest
                : rest.substring(lineNoMatch[0].length)
            return (
              relativizeResultPath(filePath, effectiveCwd) + sep + formattedRest
            )
          })
          const output = {
            mode: 'content' as const,
            numFiles: 0, // Not applicable for content mode
            filenames: [],
            content: finalLines.join('\n'),
            numLines: finalLines.length,
            ...(appliedLimit !== undefined && { appliedLimit }),
            ...(offset > 0 && { appliedOffset: offset }),
            ...(stoppedByMessage ? { stoppedByMessage: true } : {}),
          }
          return { data: output }
        }

        if (output_mode === 'count') {
          // Official 2.1.327 (#414, SEA `mHn`): sort count results by file path
          // before paging with head_limit & offset so pages are deterministic.
          const sortedCountResults = sortGrepCountLines(results)
          // Apply head_limit first to avoid relativizing entries that will be discarded.
          const { items: limitedResults, appliedLimit } = applyHeadLimit(
            sortedCountResults,
            head_limit,
            offset,
          )

          // Convert absolute paths to relative paths to save tokens
          const finalCountLines = limitedResults.map(line => {
            // Lines have format: /absolute/path:count
            const colonIndex = line.lastIndexOf(':')
            if (colonIndex > 0) {
              const filePath = line.substring(0, colonIndex)
              const count = line.substring(colonIndex)
              return relativizeResultPath(filePath, effectiveCwd) + count
            }
            return line
          })

          // Parse count output to extract total matches and file count
          let totalMatches = 0
          let fileCount = 0
          for (const line of finalCountLines) {
            const colonIndex = line.lastIndexOf(':')
            if (colonIndex > 0) {
              const countStr = line.substring(colonIndex + 1)
              const count = parseInt(countStr, 10)
              if (!isNaN(count)) {
                totalMatches += count
                fileCount += 1
              }
            }
          }

          const output = {
            mode: 'count' as const,
            numFiles: fileCount,
            filenames: [],
            content: finalCountLines.join('\n'),
            numMatches: totalMatches,
            ...(appliedLimit !== undefined && { appliedLimit }),
            ...(offset > 0 && { appliedOffset: offset }),
            ...(stoppedByMessage ? { stoppedByMessage: true } : {}),
          }
          return { data: output }
        }

        // For files_with_matches mode (default)
        // Use allSettled so a single ENOENT (file deleted between ripgrep's scan
        // and this stat) does not reject the whole batch. Failed stats sort as mtime 0.
        const stats = await Promise.allSettled(
          results.map(_ => getFsImplementation().stat(_)),
        )
        const sortedMatches = results
          // Sort by modification time
          .map((_, i) => {
            const r = stats[i]!
            return [
              _,
              r.status === 'fulfilled' ? (r.value.mtimeMs ?? 0) : 0,
            ] as const
          })
          .sort((a, b) => {
            if (process.env.NODE_ENV === 'test') {
              // In tests, we always want to sort by filename, so that results are deterministic
              return a[0].localeCompare(b[0])
            }
            const timeComparison = b[1] - a[1]
            if (timeComparison === 0) {
              // Sort by filename as a tiebreaker
              return a[0].localeCompare(b[0])
            }
            return timeComparison
          })
          .map(_ => _[0])

        // Apply head_limit to sorted file list (like "| head -N")
        const { items: finalMatches, appliedLimit } = applyHeadLimit(
          sortedMatches,
          head_limit,
          offset,
        )

        // Convert absolute paths to relative paths to save tokens
        const relativeMatches = finalMatches.map(f =>
          relativizeResultPath(f, effectiveCwd),
        )

        const output = {
          mode: 'files_with_matches' as const,
          filenames: relativeMatches,
          numFiles: relativeMatches.length,
          ...(appliedLimit !== undefined && { appliedLimit }),
          ...(offset > 0 && { appliedOffset: offset }),
          ...(stoppedByMessage ? { stoppedByMessage: true } : {}),
        }

        return {
          data: output,
        }
      },
    }
  },
} satisfies ToolDef<InputSchema, Output>)

function absolutizeRipgrepLine(
  line: string,
  root: SearchRoot,
  outputMode: string,
): string {
  if (outputMode === 'content' && line === '--') {
    return line
  }
  if (outputMode !== 'content' && outputMode !== 'count') {
    return isAbsolute(line) ? line : join(root.canonical, line)
  }
  if (outputMode === 'content') {
    const nulIdx = line.indexOf('\0')
    if (nulIdx > 0) {
      const filePath = line.slice(0, nulIdx)
      const rest = line.slice(nulIdx)
      const absolute = isAbsolute(filePath)
        ? filePath
        : join(root.canonical, filePath)
      return absolute + rest
    }
  }
  const sepIdx =
    outputMode === 'count' ? line.lastIndexOf(':') : line.indexOf(':')
  if (sepIdx <= 0) {
    return isAbsolute(line) ? line : join(root.canonical, line)
  }
  const filePath = line.slice(0, sepIdx)
  const rest = line.slice(sepIdx)
  const absolute = isAbsolute(filePath)
    ? filePath
    : join(root.canonical, filePath)
  return absolute + rest
}

/**
 * Official 2.1.327 (#414, SEA `mHn`): deterministic comparator for grouped grep
 * entries by file path (UTF-16 code-unit order, tie-breaking on joined lines).
 */
function compareGrepFileGroups(
  a: { path: string; lines: string[] },
  b: { path: string; lines: string[] },
): number {
  if (a.path < b.path) return -1
  if (a.path > b.path) return 1
  const aJoined = a.lines.join('\n')
  const bJoined = b.lines.join('\n')
  return aJoined < bJoined ? -1 : aJoined > bJoined ? 1 : 0
}

/**
 * Official 2.1.327 (#414, SEA `zns`/`mHn`): group ripgrep content lines by
 * file path (handling `\0`-delimited `--null` output, `--` context separators,
 * `path:line:text`, `path-line-text`, and `-n: false` `path:text`/`path-text`
 * context lines), sort file groups by path, and re-join.
 */
export function sortGrepContentLines(
  lines: readonly string[],
  hasContextBreaks = false,
): string[] {
  if (lines.length <= 1) return [...lines]
  const groups: Array<{ path: string; lines: string[] }> = []
  const byPath = new Map<string, { path: string; lines: string[] }>()
  let currentGroup: { path: string; lines: string[] } | null = null
  let sawSeparator = false
  const ungrouped: string[] = []

  // Split into hunks separated by `--` so before-context lines (including
  // `-n: false` `path-text` and context text containing `:digits:` like
  // `b.ts-1-time=12:34:56`) can resolve against match-line paths in the same
  // hunk without mis-grouping filenames containing `-<digits>-`.
  const hunks: string[][] = [[]]
  for (const line of lines) {
    if (line === '--') {
      hunks.push([])
    } else {
      hunks[hunks.length - 1]!.push(line)
    }
  }

  const analyzeHunk = (
    hunkLines: readonly string[],
  ): { matchPaths: string[]; hasLineNumbers: boolean } => {
    const withLineNo = new Set<string>()
    const withoutLineNo = new Set<string>()
    for (const l of hunkLines) {
      if (l.includes('\0')) continue
      const mLineNo = /^((?:[A-Za-z]:)?[^:\r\n]+):\d+:/.exec(l)
      if (mLineNo?.[1]) {
        withLineNo.add(mLineNo[1])
      } else {
        const mColon = /^((?:[A-Za-z]:)?[^:\r\n]+):/.exec(l)
        if (mColon?.[1]) {
          withoutLineNo.add(mColon[1])
        }
      }
    }
    const hasLineNumbers = withLineNo.size > 0
    const pathSet = hasLineNumbers ? withLineNo : withoutLineNo
    const matchPaths = Array.from(pathSet).sort((a, b) => b.length - a.length)
    return { matchPaths, hasLineNumbers }
  }

  const extractPath = (
    line: string,
    hunkMatchPaths: readonly string[],
    hunkHasLineNumbers: boolean,
  ): string | null => {
    const nulIdx = line.indexOf('\0')
    if (nulIdx > 0) {
      return line.slice(0, nulIdx)
    }
    if (hasContextBreaks && currentGroup !== null) {
      if (line.startsWith(currentGroup.path)) {
        const suffix = line.slice(currentGroup.path.length)
        if (
          /^-\d+-/.test(suffix) ||
          (!hunkHasLineNumbers && suffix.startsWith('-'))
        ) {
          return currentGroup.path
        }
      }
    }
    if (hasContextBreaks && hunkMatchPaths.length > 0) {
      for (const candidatePath of hunkMatchPaths) {
        if (!line.startsWith(candidatePath)) continue
        const suffix = line.slice(candidatePath.length)
        if (
          /^-\d+-/.test(suffix) ||
          (!hunkHasLineNumbers && suffix.startsWith('-'))
        ) {
          return candidatePath
        }
      }
    }
    const matchWithLineNo = /^((?:[A-Za-z]:)?[^:\r\n]+):\d+:/.exec(line)
    if (matchWithLineNo?.[1]) return matchWithLineNo[1]
    if (hasContextBreaks) {
      const dashMatch = /^((?:[A-Za-z]:)?[^:\r\n]+?)-\d+-/.exec(line)
      if (dashMatch?.[1]) return dashMatch[1]
    }
    // Fallback for `-n: false` (`path:text` without line numbers).
    const colonMatch = /^((?:[A-Za-z]:)?[^:\r\n]+):/.exec(line)
    if (colonMatch?.[1]) return colonMatch[1]
    return null
  }

  for (let hunkIdx = 0; hunkIdx < hunks.length; hunkIdx++) {
    if (hunkIdx > 0) {
      currentGroup = null
      sawSeparator = true
    }
    const hunkLines = hunks[hunkIdx]!
    if (hunkLines.length === 0) continue
    const { matchPaths, hasLineNumbers } = analyzeHunk(hunkLines)
    for (const line of hunkLines) {
      const path = extractPath(line, matchPaths, hasLineNumbers)
      if (path === null) {
        if (currentGroup) {
          currentGroup.lines.push(line)
        } else {
          ungrouped.push(line)
        }
        sawSeparator = false
        continue
      }
      let group = byPath.get(path)
      if (!group) {
        group = { path, lines: [] }
        byPath.set(path, group)
        groups.push(group)
      } else if (
        hasContextBreaks &&
        group.lines.length > 0 &&
        group.lines[group.lines.length - 1] !== '--' &&
        (sawSeparator || (currentGroup !== null && currentGroup !== group))
      ) {
        group.lines.push('--')
      }
      group.lines.push(line)
      currentGroup = group
      sawSeparator = false
    }
  }

  if (groups.length === 0) {
    return [...lines]
  }

  // Strip trailing `--` separators that belonged to a file transition
  for (const group of groups) {
    while (
      group.lines.length > 0 &&
      group.lines[group.lines.length - 1] === '--'
    ) {
      group.lines.pop()
    }
  }

  groups.sort(compareGrepFileGroups)

  const sorted: string[] = []
  for (const group of groups) {
    if (group.lines.length === 0) continue
    if (hasContextBreaks && sorted.length > 0) {
      sorted.push('--')
    }
    for (const l of group.lines) {
      sorted.push(l)
    }
  }
  for (const l of ungrouped) {
    sorted.push(l)
  }
  return sorted
}

/**
 * Official 2.1.327 (#414, SEA `mHn`): sort ripgrep count lines (`path:count`)
 * by file path before pagination.
 */
export function sortGrepCountLines(lines: readonly string[]): string[] {
  if (lines.length <= 1) return [...lines]
  return lines
    .map(line => {
      const colonIdx = line.lastIndexOf(':')
      const path = colonIdx > 0 ? line.slice(0, colonIdx) : line
      return { path, lines: [line] }
    })
    .sort(compareGrepFileGroups)
    .flatMap(entry => entry.lines)
}

/**
 * Official 2.1.334 `Drs` (#514): split a Grep `glob` parameter on whitespace
 * and on depth-0 commas outside `{...}` braces and `[...]` character classes
 * (so `*.{ts,tsx},*.js` splits into `['*.{ts,tsx}', '*.js']`).
 */
export function splitGrepGlobPatterns(
  glob: string,
  isWindows = getPlatform() === 'windows',
): string[] {
  const out: string[] = []
  const tokens = glob.split(/\s+/)
  const tokenRe = isWindows
    ? /\\,|\[[!^]?\]?[^\]]*\]|[{},]/g
    : /\\.|\[[!^]?\]?[^\]]*\]|[{},]/g
  for (const token of tokens) {
    if (token.includes('{') && token.includes('}')) {
      let depth = 0
      let start = 0
      for (const m of token.matchAll(tokenRe)) {
        const ch = m[0]
        const idx = m.index ?? 0
        if (ch === '{') {
          depth++
        } else if (ch === '}') {
          depth = Math.max(0, depth - 1)
        } else if (ch === ',' && depth === 0) {
          out.push(token.slice(start, idx))
          start = idx + 1
        }
      }
      out.push(token.slice(start))
    } else {
      out.push(...token.split(',').filter(Boolean))
    }
  }
  return out.filter(Boolean)
}

function extractPathFromGrepResultLine(
  line: string,
  outputMode: 'content' | 'files_with_matches' | 'count',
): string | null {
  let rawPath: string
  if (outputMode === 'content') {
    const nulIdx = line.indexOf('\0')
    if (nulIdx < 0) return null
    rawPath = line.substring(0, nulIdx)
  } else if (outputMode === 'count') {
    const colonIdx = line.lastIndexOf(':')
    rawPath = colonIdx > 0 ? line.substring(0, colonIdx) : line
  } else {
    rawPath = line
  }
  return sep === '\\' ? rawPath.replaceAll('/', '\\') : rawPath
}

const MAX_GREP_LINE_CHARS = 500

type RgJsonTextOrBytes = { text?: string; bytes?: string }
type RgJsonSubmatch = {
  match?: RgJsonTextOrBytes
  start?: number
  end?: number
}
type RgJsonEvent = {
  type?: string
  data?: {
    path?: RgJsonTextOrBytes
    lines?: RgJsonTextOrBytes
    line_number?: number | null
    submatches?: RgJsonSubmatch[]
    binary_offset?: number | null
  }
}

function decodeRgTextOrBytes(val: RgJsonTextOrBytes | undefined): string {
  if (val?.text !== undefined) return val.text
  if (val?.bytes !== undefined) {
    return Buffer.from(val.bytes, 'base64').toString('utf8')
  }
  return ''
}

function stripSingleTrailing(str: string, suffix: string): string {
  return str.endsWith(suffix) ? str.slice(0, -suffix.length) : str
}

function omitLongGrepLine(line: string, kind: 'match' | 'context'): string {
  return line.length > MAX_GREP_LINE_CHARS
    ? `[Omitted long ${kind === 'match' ? 'matching' : 'context'} line]`
    : line
}

/**
 * Official 2.1.332 `qrs` + `hje` (#67): parse `rg --json` events into
 * `\0`-delimited content lines, preserving:
 * - empty matches at EOF with no trailing newline (`""` -> 1 output line)
 * - multiline `-o` matches without spurious blank lines (single trailing `\n` strip)
 * - exact byte-offset line numbering in non-UTF-8 files (`lines.bytes` base64)
 */
export function parseGrepJsonContentLines(
  jsonLines: readonly string[],
  opts: {
    contextBreaks: boolean
    onlyMatching: boolean
    includeFilename?: boolean
  },
): string[] {
  const { contextBreaks, onlyMatching, includeFilename = true } = opts
  const out: string[] = []
  let currentPath: string | null = null
  let lastLineNumber = -1
  let fileStartIdx = 0

  for (const raw of jsonLines) {
    if (!raw.startsWith('{')) continue
    let evt: RgJsonEvent
    try {
      evt = JSON.parse(raw) as RgJsonEvent
    } catch {
      continue
    }
    if (evt.type === 'begin') {
      currentPath = decodeRgTextOrBytes(evt.data?.path)
      lastLineNumber = -1
      fileStartIdx = out.length
      continue
    }
    if (evt.type === 'end') {
      if (
        typeof evt.data?.binary_offset === 'number' &&
        out.length > fileStartIdx
      ) {
        const prefix = includeFilename && currentPath ? `${currentPath}\0` : ''
        out.push(
          `${prefix}binary file matches (found "\\0" byte around offset ${evt.data.binary_offset})`,
        )
      }
      currentPath = null
      continue
    }
    if (evt.type !== 'match' && evt.type !== 'context') continue

    const data = evt.data ?? {}
    const filePath = decodeRgTextOrBytes(data.path) || currentPath || ''
    const prefix = includeFilename && filePath !== '' ? `${filePath}\0` : ''
    const lineNumber = data.line_number ?? 0
    const linesText = decodeRgTextOrBytes(data.lines).replace(/\r?\n$/, '')

    if (contextBreaks && out.length > 0 && lineNumber > lastLineNumber + 1) {
      out.push('--')
    }

    if (evt.type === 'match' && onlyMatching && data.submatches?.length) {
      const rawLineBytes =
        data.lines?.bytes === undefined
          ? Buffer.from(linesText)
          : Buffer.from(data.lines.bytes, 'base64')
      let curLine = lineNumber
      let nextNl = rawLineBytes.indexOf(10)
      for (const sub of data.submatches) {
        const subStart = sub.start ?? 0
        while (nextNl >= 0 && nextNl < subStart) {
          curLine++
          nextNl = rawLineBytes.indexOf(10, nextNl + 1)
        }
        const matchStr = stripSingleTrailing(
          decodeRgTextOrBytes(sub.match),
          '\n',
        )
        const parts = matchStr.split('\n')
        for (let idx = 0; idx < parts.length; idx++) {
          const cleaned = stripSingleTrailing(parts[idx]!, '\r')
          out.push(
            `${prefix}${curLine + idx}:${omitLongGrepLine(cleaned, 'match')}`,
          )
        }
      }
      let extraLines = 0
      for (let i = 0; i < linesText.length; i++) {
        if (linesText.charCodeAt(i) === 10) extraLines++
      }
      lastLineNumber = lineNumber + extraLines
      continue
    }

    const kind = evt.type === 'match' ? 'match' : 'context'
    const sepChar = kind === 'match' ? ':' : '-'
    const splitLines = linesText
      .split('\n')
      .map(l => stripSingleTrailing(l, '\r'))
    for (let idx = 0; idx < splitLines.length; idx++) {
      out.push(
        `${prefix}${lineNumber + idx}${sepChar}${omitLongGrepLine(splitLines[idx]!, kind)}`,
      )
    }
    lastLineNumber = lineNumber + splitLines.length - 1
  }

  return out
}

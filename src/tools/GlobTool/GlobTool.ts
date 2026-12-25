import { isAbsolute } from 'path'
import { z } from 'zod/v4'
import {
  buildTool,
  isNativeToolDisabledInThisProcess,
  type ToolDef,
  type ToolDeps,
  type ToolResult,
  type ValidationResult,
} from 'src/Tool.js'
import { getCwd, runWithCwd } from 'src/utils/cwd.js'
import { isENOENT } from 'src/utils/errors.js'
import { FILE_NOT_FOUND_CWD_NOTE, suggestPathUnderCwd } from 'src/utils/file.js'
import { getFsImplementation } from 'src/utils/fsOperations.js'
import {
  extractGlobBaseDirectory,
  extractRelativeGlobSearchScope,
  GLOB_TIMED_OUT_NOTICE,
  glob,
} from 'src/utils/glob.js'
import { getMacosContainersDescriptionNote } from 'src/utils/searchRootGuard.js'
import { noteApprovedFileToolPath } from 'src/utils/fileToolApprovedOpen.js'
import { lazySchema } from 'src/utils/lazySchema.js'
import { expandPath, toRelativePath } from 'src/utils/path.js'
import { remoteHostForwardRefusal } from 'src/services/tools/remoteToolHost.js'
import { checkReadPermissionForTool } from 'src/utils/permissions/filesystem.js'
import type { PermissionDecision } from 'src/utils/permissions/PermissionResult.js'
import { matchWildcardPattern } from 'src/utils/permissions/shellRuleMatching.js'
import { DESCRIPTION, GLOB_TOOL_NAME } from './prompt.js'
import {
  getToolUseSummary,
  renderToolResultMessage,
  renderToolUseErrorMessage,
  renderToolUseMessage,
  userFacingName,
} from './UI.js'

const inputSchema = lazySchema(() =>
  z.strictObject({
    pattern: z.string().describe('The glob pattern to match files against'),
    path: z
      .string()
      .optional()
      .describe(
        'The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter "undefined" or "null" - simply omit it for the default behavior. Must be a valid directory path if provided.',
      ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

/**
 * Official 2.1.347 (#569): Default Glob file limit raised to 500 across all
 * providers (including Bedrock, Vertex, Foundry, and with telemetry off).
 */
export const DEFAULT_GLOB_MAX_RESULTS = 500

export const GLOB_STOPPED_BY_MESSAGE_EMPTY =
  'The search stopped before it finished, because a new message interrupted it. It is incomplete: no results are shown, but matches may exist.'
export const GLOB_STOPPED_BY_MESSAGE_PARTIAL =
  'The search stopped before it finished, because a new message interrupted it. Results are partial; more files may exist.'

const outputSchema = lazySchema(() =>
  z.object({
    durationMs: z
      .number()
      .describe('Time taken to execute the search in milliseconds'),
    numFiles: z.number().describe('Total number of files found'),
    filenames: z
      .array(z.string())
      .describe('Array of file paths that match the pattern'),
    truncated: z
      .boolean()
      .describe(
        `Whether results were truncated (limited to ${DEFAULT_GLOB_MAX_RESULTS} files)`,
      ),
    timedOut: z
      .boolean()
      .optional()
      .describe(
        'True when the time limit stopped the search after these paths were read, so more matches may exist. Absent otherwise.',
      ),
    stoppedByMessage: z
      .boolean()
      .optional()
      .describe(
        'True when a new message sent with Send now interrupted the search before it finished.',
      ),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

export type Output = z.infer<OutputSchema>

export const GlobTool = buildTool({
  name: GLOB_TOOL_NAME,
  searchHint: 'find files by name pattern or wildcard',
  // densable sx remoteExecution + backgrounding never
  remoteExecution: { supported: true },
  backgrounding: 'never',
  maxResultSizeChars: 100_000,
  async description() {
    return DESCRIPTION + getMacosContainersDescriptionNote()
  },
  userFacingName,
  getToolUseSummary,
  getActivityDescription(input) {
    const summary = getToolUseSummary(input)
    return summary ? `Finding ${summary}` : 'Finding files'
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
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
    return input.pattern
  },
  isSearchOrReadCommand() {
    return { isSearch: true, isRead: false }
  },
  getPath({ path }): string {
    if (isNativeToolDisabledInThisProcess(GLOB_TOOL_NAME)) {
      return path ?? ''
    }
    return path ? expandPath(path) : getCwd()
  },
  async preparePermissionMatcher({ pattern }) {
    return rulePattern => matchWildcardPattern(rulePattern, pattern)
  },
  async prompt() {
    return DESCRIPTION + getMacosContainersDescriptionNote()
  },
  renderToolUseMessage,
  renderToolUseErrorMessage,
  renderToolResultMessage,
  // Reuses Grep's render (UI.tsx:65) — shows filenames.join. durationMs/
  // numFiles are "Found 3 files in 12ms" chrome (under-count, fine).
  extractSearchText({ filenames }) {
    return filenames.join('\n')
  },
  create(deps: ToolDeps) {
    const getEffectiveCwd = (): string => deps.cwd?.() ?? getCwd()
    const getEffectivePath = (path: string | undefined): string => {
      if (isNativeToolDisabledInThisProcess(GLOB_TOOL_NAME, deps.session)) {
        return path ?? ''
      }
      return path ? expandPath(path, getEffectiveCwd()) : getEffectiveCwd()
    }
    return {
      async validateInput(input): Promise<ValidationResult> {
        // densable BT() && xd(n) — named host is not forwarded (errorCode 3)
        const hostRefusal = remoteHostForwardRefusal(input, GLOB_TOOL_NAME)
        if (hostRefusal) return { ...hostRefusal, errorCode: 3 }
        const { path } = input
        const fs = getFsImplementation()
        const effectiveCwd = getEffectiveCwd()
        // If path is provided, validate that it exists and is a directory;
        // otherwise also validate the session folder (#203) so a missing CWD
        // does not silently answer "No files found".
        if (path) {
          const absolutePath = expandPath(path, effectiveCwd)

          // SECURITY: Skip filesystem operations for UNC paths to prevent NTLM credential leaks.
          if (
            absolutePath.startsWith('\\\\') ||
            absolutePath.startsWith('//')
          ) {
            return { result: true }
          }

          let stats
          try {
            stats = await fs.stat(absolutePath)
          } catch (e: unknown) {
            if (isENOENT(e)) {
              const cwdSuggestion = await (deps.cwd
                ? runWithCwd(effectiveCwd, () =>
                    suggestPathUnderCwd(absolutePath),
                  )
                : suggestPathUnderCwd(absolutePath))
              let message = `Directory does not exist: ${path}. ${FILE_NOT_FOUND_CWD_NOTE} ${effectiveCwd}.`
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

          if (!stats.isDirectory()) {
            return {
              result: false,
              message: `Path is not a directory: ${path}`,
              errorCode: 2,
            }
          }
        } else if (
          effectiveCwd &&
          !effectiveCwd.startsWith('\\\\') &&
          !effectiveCwd.startsWith('//')
        ) {
          try {
            const stats = await fs.stat(effectiveCwd)
            if (!stats.isDirectory()) {
              return {
                result: false,
                message: `Path is not a directory: ${effectiveCwd}`,
                errorCode: 2,
              }
            }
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
      async checkPermissions(input): Promise<PermissionDecision> {
        const resolvedPath = getEffectivePath(input.path)
        noteApprovedFileToolPath(resolvedPath)
        if (isAbsolute(input.pattern)) {
          const { baseDir } = extractGlobBaseDirectory(input.pattern)
          if (baseDir) noteApprovedFileToolPath(baseDir)
        } else {
          const relativeScope = extractRelativeGlobSearchScope(
            input.pattern,
            resolvedPath,
          )
          if (relativeScope) noteApprovedFileToolPath(relativeScope.searchDir)
        }
        const resolvedInput = deps.cwd
          ? { ...input, path: resolvedPath }
          : input
        return checkReadPermissionForTool(
          GlobTool,
          resolvedInput,
          deps.permissions(),
        )
      },
      async call(input, callCtx): Promise<ToolResult<Output>> {
        const start = Date.now()
        const limit = callCtx.globLimits?.maxResults ?? DEFAULT_GLOB_MAX_RESULTS
        const effectiveCwd = getEffectiveCwd()
        const { files, truncated, timedOut, stoppedByMessage } = await glob(
          input.pattern,
          getEffectivePath(input.path),
          { limit, offset: 0 },
          callCtx.signal,
          deps.permissions(),
        )
        // Relativize paths under cwd to save tokens (same as GrepTool)
        const filenames = deps.cwd
          ? runWithCwd(effectiveCwd, () => files.map(toRelativePath))
          : files.map(toRelativePath)
        const output: Output = {
          filenames,
          durationMs: Date.now() - start,
          numFiles: filenames.length,
          truncated,
          ...(timedOut ? { timedOut: true } : {}),
          ...(stoppedByMessage ? { stoppedByMessage: true } : {}),
        }
        return {
          data: output,
        }
      },
    }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    const notices: string[] = []
    if (output.stoppedByMessage) {
      if (output.filenames.length === 0) {
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: GLOB_STOPPED_BY_MESSAGE_EMPTY,
        }
      }
      notices.push(GLOB_STOPPED_BY_MESSAGE_PARTIAL)
    }
    if (output.timedOut) {
      notices.push(GLOB_TIMED_OUT_NOTICE)
    }
    const prefix = notices.length > 0 ? `${notices.join('\n\n')}\n\n` : ''
    if (output.filenames.length === 0) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: `${prefix}No files found`,
      }
    }
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content:
        prefix +
        [
          ...output.filenames,
          ...(output.truncated
            ? [
                '(Results are truncated. Consider using a more specific path or pattern.)',
              ]
            : []),
        ].join('\n'),
    }
  },
} satisfies ToolDef<InputSchema, Output>)

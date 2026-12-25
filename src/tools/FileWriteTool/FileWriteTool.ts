import { basename, isAbsolute, sep } from 'path'
import { validateCoordinatorWriteAccess } from 'src/coordinator/writeGuard.js'
import { logEvent } from 'src/services/analytics/index.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { z } from 'zod/v4'
import { diagnosticTracker } from 'src/services/diagnosticTracking.js'
import { clearDeliveredDiagnosticsForFile } from 'src/services/lsp/LSPDiagnosticRegistry.js'
import { getLspServerManager } from 'src/services/lsp/manager.js'
import { notifyVscodeFileUpdated } from 'src/services/mcp/vscodeSdkMcp.js'
import { checkTeamMemSecrets } from 'src/services/teamMemorySync/teamMemSecretGuard.js'
import {
  discoverAndActivateSkillsForFilePath,
  refreshSkillsAfterFileWrite,
} from 'src/skills/loadSkillsDir.js'
import {
  buildTool,
  isNativeToolDisabledInThisProcess,
  resolveToolUseContext,
  type ToolDef,
  type ToolDeps,
  type ToolResult,
} from 'src/Tool.js'
import { logForDebugging } from 'src/utils/debug.js'
import { countLinesChanged, getPatchForDisplay } from 'src/utils/diff.js'
import { isBareMode, isEnvTruthy } from 'src/utils/envUtils.js'
import { isPerforceModeEnabled } from 'src/utils/perforceMode.js'
import { isENOENT } from 'src/utils/errors.js'
import { getFileModificationTime, writeTextContent } from 'src/utils/file.js'
import {
  fileStateContentMatches,
  isFullEnoughFileRead,
} from 'src/utils/fileStateCache.js'
import {
  fileHistoryEnabled,
  fileHistoryTrackEdit,
} from 'src/utils/fileHistory.js'
import { logFileOperation } from 'src/utils/fileOperationAnalytics.js'
import {
  formatNonTextFileRefusal,
  preserveBom,
  readFileSyncWithMetadata,
} from 'src/utils/fileRead.js'
import {
  noteApprovedFileToolPath,
  openApprovedRead,
  openApprovedWrite,
  SymlinkResolutionChangedError,
  takeApprovedFileToolPath,
  type ApprovedRead,
} from 'src/utils/fileToolApprovedOpen.js'
import { getFsImplementation } from 'src/utils/fsOperations.js'
import { fetchSingleFileGitDiff, type ToolUseDiff } from 'src/utils/gitDiff.js'
import { lazySchema } from 'src/utils/lazySchema.js'
import { logError } from 'src/utils/log.js'
import { stampNewMemoryContent } from 'src/memdir/stampNewMemoryContent.js'
import {
  isAutoMemPath,
  isAutoMemoryWriteBlocked,
  MEMORY_PAUSED_THIS_SESSION_MESSAGE,
} from 'src/memdir/paths.js'
import { expandPath } from 'src/utils/path.js'
import { remoteHostForwardRefusal } from 'src/services/tools/remoteToolHost.js'
import { checkBgIsolationWriteBlock } from 'src/utils/bgIsolationContainment.js'
import {
  checkBlockWritesOutsideWorkingDirectories,
  checkWritePermissionForTool,
  isBlockedDeviceOrProcessPath,
  isClaudeSignInFilePath,
  matchingRuleForInput,
  matchesPathRule,
} from 'src/utils/permissions/filesystem.js'
import { refuseCoworkMountPathWrite } from 'src/utils/filePersistence/filePersistence.js'
import type { PermissionDecision } from 'src/utils/permissions/PermissionResult.js'
import { FILE_UNEXPECTEDLY_MODIFIED_ERROR } from '../FileEditTool/constants.js'
import { gitDiffSchema, hunkSchema } from '../FileEditTool/types.js'
import { getFastPatchFromContents } from '../FileEditTool/utils.js'
import {
  FILE_READ_DENY_CANNOT_WRITE,
  isPathCoveredByReadDenyRule,
  shouldAllowCallDespiteMissingOrPartialRead,
  shouldSkipWriteUnreadGate,
} from '../shared/fileEditReadGate.js'
import { FILE_WRITE_TOOL_NAME, getWriteToolDescription } from './prompt.js'
import {
  getToolUseSummary,
  isResultTruncated,
  renderToolResultMessage,
  renderToolUseErrorMessage,
  renderToolUseMessage,
  renderToolUseRejectedMessage,
  userFacingName,
} from './UI.js'

import { isRemoteEnvEnabled } from 'src/utils/residualFinalEnvGates.js'
// SEA #1318 (`eei`, `gIa`, `_Ia` @281327668): prevent Write from overwriting a large
// CLAUDE.md, rules file, or @-included file after seeing only its start.
const WRITE_START_ONLY_FILE_MESSAGE =
  'You were given only the start of this file, and nothing shows that you have since read all of it in one call, so a Write could lose the rest. To change part of it, use Edit. To replace it whole, first Read it in one call with no offset or limit. If Read returns only a page or says the file is too large, Read it again with allow_large: true. If even that cannot return all of it, use Edit.'

const WRITE_START_ONLY_KNOWN_MESSAGE =
  "Only the start of this file was given in this session, so a Write could lose the rest. Nothing was written. To change it, use Edit. If Edit says that the path is a link, use it on the link's target."

const WRITE_START_ONLY_UNKNOWN_MESSAGE =
  'Nothing was written. Only the start of a file was given in this session, and it could not be checked that this path is a different file. To change this file, use Edit.'

type StartOnlyContext = {
  readFileState?: {
    holdsOnlyStartOf?: (filePath: string) => boolean
  }
  startOnlyFiles?: 'unreadable' | readonly string[]
}

async function checkWriteStartOnlyFile(
  fullFilePath: string,
  context: StartOnlyContext,
): Promise<{ message: string; errorCode: 19 | 20 } | undefined> {
  if (context.readFileState?.holdsOnlyStartOf?.(fullFilePath)) {
    return { message: WRITE_START_ONLY_FILE_MESSAGE, errorCode: 19 }
  }
  const startOnlyFiles = context.startOnlyFiles
  if (startOnlyFiles === undefined) {
    return undefined
  }
  if (startOnlyFiles === 'unreadable') {
    return { message: WRITE_START_ONLY_UNKNOWN_MESSAGE, errorCode: 20 }
  }
  const normalizedTarget = fullFilePath.normalize('NFC')
  const matched = startOnlyFiles.some(
    p => p.normalize('NFC') === normalizedTarget,
  )
  return matched
    ? { message: WRITE_START_ONLY_KNOWN_MESSAGE, errorCode: 20 }
    : undefined
}

const inputSchema = lazySchema(() =>
  z.strictObject({
    file_path: z
      .string()
      .describe(
        'The absolute path to the file to write (must be absolute, not relative)',
      ),
    content: z.string().describe('The content to write to the file'),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    type: z
      .enum(['create', 'update'])
      .describe(
        'Whether a new file was created or an existing file was updated',
      ),
    filePath: z.string().describe('The path to the file that was written'),
    content: z.string().describe('The content that was written to the file'),
    structuredPatch: z
      .array(hunkSchema())
      .describe(
        'Diff patch showing the changes (empty when nothing changed, the diff timed out, or — with originalFile null on an update — the previous content was too large to diff)',
      ),
    originalFile: z
      .string()
      .nullable()
      .describe(
        'The original file content before the write (null for new files, or when the previous content was too large to include)',
      ),
    gitDiff: gitDiffSchema().optional(),
    userModified: z
      .boolean()
      .optional()
      .describe('Whether the user modified the proposed content'),
    memdirStamped: z
      .boolean()
      .optional()
      .describe('Whether auto-memory stamping rewrote the content'),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

const outputSchemaAcrossProcesses = lazySchema(() =>
  outputSchema().extend({
    filePath: z.string().optional(),
    userModified: z.boolean().optional(),
    memdirStamped: z.boolean().optional().catch(undefined),
  }),
)

/** densable 2.1.239 — subagent REPORT/SUMMARY/FINDINGS/ANALYSIS.md gate. */
const SUBAGENT_REPORT_NAME = /^(REPORT|SUMMARY|FINDINGS|ANALYSIS).*\.md$/i
const SUBAGENT_REPORT_BLOCKED =
  'Subagents should return findings as text, not write report files. Include this content in your final response instead.'

const USER_MODIFIED_NOTE =
  ' The user modified your proposed content before accepting it.'

/** densable mNr — Perforce unopened read-only copy. */
const PERFORCE_UNOPENED_READONLY =
  'File is read-only — it has not been opened for edit in Perforce. Run `p4 edit <file>` to check it out, then retry. Do not chmod the file writable; that bypasses Perforce tracking.'

/**
 * densable SEA `TB=10485760` — shared with remote read-handle cap.
 * Write still full-reads for staleness; when prior content exceeds this length,
 * omit structuredPatch/originalFile (and VSCode/gitDiff side channels) so the
 * post-write result build cannot OOM. Not a skip-read / invent 10MB write gate.
 */
const WRITE_OMIT_OLD_CONTENT_CHARS = 10_485_760

/** densable hNr(mode) — CLAUDE_CODE_PERFORCE_MODE && (mode & 128) === 0 */
function isPerforceUnopenedReadOnly(mode: number): boolean {
  return isPerforceModeEnabled() && (mode & 128) === 0
}

/**
 * Local safety (not densable): directory / FIFO must not reach call().
 * Raw EISDIR after shouldSkipWriteUnreadGate lets the model try to delete
 * the directory. errorCode 10 matches FileRead/FileEdit directory rejects;
 * do not reuse 5 (subagent report) or 6 (Perforce). FIFO is detected via
 * mode bits so the densable 239 source lock stays intact.
 */
const STAT_FILE_TYPE_MASK = 0o170000
const STAT_FIFO_TYPE = 0o010000

function isExistingDirectoryOrFifo(fileStat: {
  mode: number
  isDirectory: () => boolean
}): boolean {
  return (
    fileStat.isDirectory() ||
    (fileStat.mode & STAT_FILE_TYPE_MASK) === STAT_FIFO_TYPE
  )
}

export type Output = z.infer<OutputSchema>
export type FileWriteToolInput = InputSchema

const WRITE_ALT_CONTENT_KEYS = ['file_text', 'file_content'] as const
const WRITE_REPEATED_ALIASES: Record<
  'file_path' | 'content',
  readonly string[]
> = {
  file_path: ['path', 'file'],
  content: [...WRITE_ALT_CONTENT_KEYS, 'new_text', 'body', 'text', 'contents'],
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * SEA `Qgo` — repair common Write parameter aliases and ignore stray parameters.
 */
export function coerceWriteInputRaw(input: unknown): {
  input: Record<string, unknown>
  shapeClass: string
  resultNote: string
} | null {
  if (!isPlainRecord(input)) return null
  const next: Record<string, unknown> = { ...input }
  const shapeClasses: string[] = []
  const notes: string[] = []

  if (!Object.hasOwn(next, 'file_path') && typeof next.path === 'string') {
    next.file_path = next.path
    delete next.path
    shapeClasses.push('path')
    notes.push('`path` was read as `file_path`.')
  }

  const presentAltContent = WRITE_ALT_CONTENT_KEYS.filter(k =>
    Object.hasOwn(next, k),
  )
  const [altKey] = presentAltContent
  if (
    altKey !== undefined &&
    presentAltContent.length === 1 &&
    !Object.hasOwn(next, 'content') &&
    typeof next[altKey] === 'string'
  ) {
    next.content = next[altKey]
    delete next[altKey]
    shapeClasses.push(altKey)
    notes.push(`\`${altKey}\` was read as \`content\`.`)
  }

  if (Object.hasOwn(next, 'description')) {
    delete next.description
    shapeClasses.push('drop_description')
    notes.push('`description` was ignored.')
  }

  if (next.command === 'create') {
    delete next.command
    shapeClasses.push('drop_command_create')
    notes.push('`command` was ignored.')
  }

  for (const field of ['file_path', 'content'] as const) {
    for (const alias of WRITE_REPEATED_ALIASES[field]) {
      if (typeof next[field] === 'string' && next[alias] === next[field]) {
        delete next[alias]
        shapeClasses.push(`repeated_${alias}`)
        notes.push(`\`${alias}\` repeated \`${field}\` and was ignored.`)
      }
    }
  }

  if (shapeClasses.length === 0) return null
  return {
    input: next,
    shapeClass: shapeClasses.join(','),
    resultNote: `Note: ${FILE_WRITE_TOOL_NAME}'s parameters are named \`file_path\` and \`content\`. ${notes.join(' ')}`,
  }
}

export const FileWriteTool = buildTool({
  name: FILE_WRITE_TOOL_NAME,
  searchHint: 'create or overwrite files',
  // densable Hv remoteExecution + backgrounding never
  remoteExecution: {
    supported: true,
    decidingInputFields: ['file_path', 'content'],
  },
  backgrounding: 'never',
  maxResultSizeChars: 100_000,
  strict: true,
  async description() {
    return 'Write a file to the local filesystem.'
  },
  userFacingName,
  getToolUseSummary,
  getActivityDescription(input) {
    const summary = getToolUseSummary(input)
    return summary ? `Writing ${summary}` : 'Writing file'
  },
  async prompt() {
    return getWriteToolDescription()
  },
  renderToolUseMessage,
  isResultTruncated,
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  coerceInput(input) {
    const coerced = coerceWriteInputRaw(input)
    if (coerced === null) return null
    const parsed = inputSchema().safeParse(coerced.input)
    return parsed.success ? { ...coerced, input: parsed.data } : null
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  get outputSchemaAcrossProcesses() {
    return outputSchemaAcrossProcesses()
  },
  fromAnotherProcess(data, input, opts) {
    return {
      data: {
        ...data,
        filePath: String(input.file_path ?? data.filePath ?? ''),
        userModified: opts?.userModified === true,
      },
    }
  },
  toAutoClassifierInput(input) {
    return `${input.file_path}: ${input.content}`
  },
  getPath(input): string {
    return input.file_path
  },
  inputsEquivalent(a, b) {
    if (a.file_path !== b.file_path) return false
    if (a.content === b.content) return true
    return a.content.replace(/\n+$/, '') === b.content.replace(/\n+$/, '')
  },
  stripForStorage(output) {
    if (typeof output !== 'object' || output === null) return output
    if (output.type !== 'update') return output
    if (output.content === '' && (output.originalFile ?? '') === '') {
      return output
    }
    // densable SEA: already-omitted large update (empty patch + null original)
    if (
      Array.isArray(output.structuredPatch) &&
      output.structuredPatch.length === 0 &&
      output.originalFile === null
    ) {
      return output
    }
    return { ...output, content: '', originalFile: null }
  },
  backfillObservableInput(input) {
    // hooks.mdx documents file_path as absolute; expand so hook allowlists
    // can't be bypassed via ~ or relative paths.
    if (
      typeof input.file_path === 'string' &&
      !isNativeToolDisabledInThisProcess(FILE_WRITE_TOOL_NAME)
    ) {
      input.file_path = expandPath(input.file_path)
    }
  },
  async preparePermissionMatcher({ file_path }) {
    // densable hqe: allow-style single-segment dir/** is cwd-only (#44)
    return pattern => matchesPathRule(pattern, file_path)
  },
  renderToolUseRejectedMessage,
  renderToolUseErrorMessage,
  renderToolResultMessage,
  extractSearchText() {
    // Transcript render shows either content (create, via HighlightedCode)
    // or a structured diff (update). The heuristic's 'content' allowlist key
    // would index the raw content string even in update mode where it's NOT
    // shown — phantom. Under-count: tool_use already indexes file_path.
    return ''
  },
  create(deps: ToolDeps) {
    return {
      async checkPermissions(input, callCtx): Promise<PermissionDecision> {
        const resolvedFilePath = deps.cwd
          ? expandPath(input.file_path, deps.cwd())
          : input.file_path
        noteApprovedFileToolPath(resolvedFilePath, callCtx.toolUseId)
        const resolvedInput =
          resolvedFilePath !== input.file_path
            ? { ...input, file_path: resolvedFilePath }
            : input
        return checkWritePermissionForTool(
          FileWriteTool,
          resolvedInput,
          deps.permissions(),
        )
      },
      async validateInput({ file_path, content, ...rest }, callCtx) {
        // densable BT() && xd(n) — named host is not forwarded (errorCode 14)
        const hostRefusal = remoteHostForwardRefusal(
          {
            file_path,
            content,
            ...rest,
          },
          FILE_WRITE_TOOL_NAME,
        )
        if (hostRefusal) return { ...hostRefusal, errorCode: 14 }
        // Official 2.1.333 (#274 `syn`): refuse Cowork connected-folder mount paths
        const coworkMountRefusal = refuseCoworkMountPathWrite(
          FILE_WRITE_TOOL_NAME,
          'file_path',
          file_path,
        )
        if (coworkMountRefusal) return coworkMountRefusal
        const fullFilePath = expandPath(file_path, deps.cwd?.())

        // Official 2.1.326 #307 / #309: refuse writes to Claude sign-in files or
        // blocked device/process files even before permission prompts.
        if (isClaudeSignInFilePath(fullFilePath)) {
          return {
            result: false,
            message: `Cannot write to Claude Code sign-in file ${fullFilePath}. Sign-in files such as .credentials.json are protected from modification.`,
            errorCode: 15,
          }
        }
        if (isBlockedDeviceOrProcessPath(fullFilePath)) {
          return {
            result: false,
            message: `Cannot write to device or process file ${fullFilePath}.`,
            errorCode: 16,
          }
        }

        // densable 2.1.217 #5 hsr — bg / worktree isolation containment (errorCode 7)
        // Official 2.1.331: deps.agentWorktree (projected from toolUseContext.agentWorktree)
        const isolationBlock = checkBgIsolationWriteBlock(fullFilePath, {
          agentId: deps.agentId,
          agentWorktree: deps.agentWorktree,
        })
        if (isolationBlock) {
          return { result: false, message: isolationBlock, errorCode: 7 }
        }

        // densable 2.1.239: subagent must return findings as text, not report.md
        if (deps.agentId && SUBAGENT_REPORT_NAME.test(basename(fullFilePath))) {
          logEvent('tengu_subagent_md_report_blocked', {
            contentBytes: Buffer.byteLength(content),
          })
          return {
            result: false,
            message: SUBAGENT_REPORT_BLOCKED,
            errorCode: 5,
          }
        }

        // Reject writes to team memory files that contain secrets
        const secretError = checkTeamMemSecrets(fullFilePath, content)
        if (secretError) {
          return { result: false, message: secretError, errorCode: 0 }
        }

        // Check if path should be ignored based on permission settings
        const permissionContext = deps.permissions()
        const denyRule = matchingRuleForInput(
          fullFilePath,
          permissionContext,
          'edit',
          'deny',
        )
        if (denyRule !== null) {
          return {
            result: false,
            message:
              'File is in a directory that is denied by your permission settings.',
            errorCode: 1,
          }
        }

        // densable l8t — Read deny covers this path/tool → dedicated write copy
        // (errorCode 13), not the generic "has not been read yet" unread message.
        if (isPathCoveredByReadDenyRule(fullFilePath, permissionContext)) {
          return {
            result: false,
            message: FILE_READ_DENY_CANNOT_WRITE,
            errorCode: 13,
          }
        }

        // SECURITY: Skip filesystem operations for UNC paths to prevent NTLM credential leaks.
        // On Windows, fs.existsSync() on UNC paths triggers SMB authentication which could
        // leak credentials to malicious servers. Let the permission check handle UNC paths.
        if (fullFilePath.startsWith('\\\\') || fullFilePath.startsWith('//')) {
          return { result: true }
        }

        const fs = getFsImplementation()
        let fileMtimeMs: number
        try {
          const fileStat = await fs.stat(fullFilePath)
          // densable hNr(d.mode) → errorCode 6 + mNr.
          if (isPerforceUnopenedReadOnly(fileStat.mode)) {
            return {
              result: false,
              message: PERFORCE_UNOPENED_READONLY,
              errorCode: 6,
            }
          }
          // Local: refuse directory/FIFO with a filename hint (errorCode 10).
          if (isExistingDirectoryOrFifo(fileStat)) {
            const kind = fileStat.isDirectory()
              ? 'an existing directory'
              : 'a FIFO or pipe, not a regular file'
            return {
              result: false,
              message: `Cannot write '${file_path}': the specified path is ${kind}. Specify a path that includes a filename.`,
              errorCode: 10,
            }
          }
          fileMtimeMs = fileStat.mtimeMs
        } catch (e) {
          if (isENOENT(e)) {
            return validateCoordinatorWriteAccess({
              filePath: fullFilePath,
              sourceTool: 'FileWriteTool',
            })
          }
          throw e
        }

        const startOnlyRefusal = await checkWriteStartOnlyFile(
          fullFilePath,
          resolveToolUseContext(deps, callCtx) as StartOnlyContext,
        )
        if (startOnlyRefusal !== undefined) {
          return {
            result: false,
            message: startOnlyRefusal.message,
            errorCode: startOnlyRefusal.errorCode,
          }
        }

        // densable 2.1.228 #17 Write: existing file requires prior non-partial read
        // (errorCode 2) unless guardSkipped (non-legacy model + Read auto-allow).
        // stale mtime uses HOe+xOe content equality bypass (errorCode 3).
        const readTimestamp = deps.readFileState.get(fullFilePath)
        if (!readTimestamp || readTimestamp.isPartialView) {
          // densable:
          //   f=!c&&!ZYd(n)&&!J4t(d)&&MCt(nu,n,r,yn(r))
          //   if(!f) return not-read errorCode 2; return ok
          const guardSkipped = shouldSkipWriteUnreadGate(
            fullFilePath,
            resolveToolUseContext(deps, callCtx),
            Boolean(readTimestamp),
            readTimestamp?.isPartialView === true,
          )
          logEvent('tengu_write_tool_not_read_hypothetical', {
            isPartialView: readTimestamp?.isPartialView === true,
            isFilePathAbsolute: isAbsolute(fullFilePath),
            guardSkipped,
          })
          if (!guardSkipped) {
            return {
              result: false,
              message:
                'File has not been read yet. Read it first before writing to it.',
              errorCode: 2,
            }
          }
          // Official 2.1.334 (#473 `Vpe`): even when the unread gate is skipped
          // (e.g. Code Mode after `/compact` or files named by compaction),
          // compare against `readBeforeCompactionToCompare` so an outside edit
          // of a pre-compaction baseline (including compare-only entries) is
          // always detected before overwriting.
          const preCompactRead =
            deps.readFileState.readBeforeCompactionToCompare?.(fullFilePath) ??
            deps.readFileState.readBeforeCompaction?.(fullFilePath)
          if (
            preCompactRead &&
            Math.floor(fileMtimeMs) > preCompactRead.timestamp
          ) {
            let contentUnchanged = false
            if (isFullEnoughFileRead(preCompactRead)) {
              try {
                const fileBuffer = await fs.readFileBytes(fullFilePath)
                const diskContent = fileBuffer
                  .toString('utf8')
                  .replaceAll('\r\n', '\n')
                contentUnchanged = fileStateContentMatches(
                  preCompactRead,
                  diskContent,
                )
              } catch {
                contentUnchanged = false
              }
            }
            if (!contentUnchanged) {
              return {
                result: false,
                message:
                  'File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.',
                errorCode: 3,
              }
            }
          }
          return validateCoordinatorWriteAccess({
            filePath: fullFilePath,
            sourceTool: 'FileWriteTool',
          })
        }

        if (readTimestamp.refreshedBehindModel === true) {
          return {
            result: false,
            message:
              'File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.',
            errorCode: 3,
          }
        }

        // Reuse mtime from the stat above — avoids a redundant statSync via
        // getFileModificationTime.
        // Official 2.1.347 (#535): for auto-memory files (e.g. MEMORY.md), also
        // check content equality even when mtime did not advance (same-ms write
        // from another session) so lines added concurrently are never overwritten.
        const lastWriteTime = Math.floor(fileMtimeMs)
        const shouldCheckSameMsMemoryConflict =
          lastWriteTime <= readTimestamp.timestamp &&
          isAutoMemPath(fullFilePath) &&
          isFullEnoughFileRead(readTimestamp)
        if (
          lastWriteTime > readTimestamp.timestamp ||
          shouldCheckSameMsMemoryConflict
        ) {
          let contentUnchanged = false
          if (isFullEnoughFileRead(readTimestamp)) {
            try {
              const fileBuffer = await fs.readFileBytes(fullFilePath)
              const diskContent = fileBuffer
                .toString('utf8')
                .replaceAll('\r\n', '\n')
              contentUnchanged = fileStateContentMatches(
                readTimestamp,
                diskContent,
              )
            } catch {
              contentUnchanged = false
            }
          }
          if (!contentUnchanged) {
            return {
              result: false,
              message:
                'File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.',
              errorCode: 3,
            }
          }
        }

        return validateCoordinatorWriteAccess({
          filePath: fullFilePath,
          sourceTool: 'FileWriteTool',
        })
      },
      async call({ file_path, content }, callCtx): Promise<ToolResult<Output>> {
        const {
          readFileState,
          updateFileHistoryState,
          dynamicSkillDirTriggers,
        } = deps
        const { userModified, parentMessage, toolUseId } = callCtx
        const fullFilePath = expandPath(file_path, deps.cwd?.())

        // Official 2.1.345 (#325) + 2.1.352 (#326): block memory writes when
        // auto-memory is turned off in this session, via CLAUDE_CODE_DISABLE_AUTO_MEMORY,
        // or via --safe-mode (including resumed conversations).
        if (isAutoMemoryWriteBlocked(fullFilePath)) {
          throw new Error(MEMORY_PAUSED_THIS_SESSION_MESSAGE)
        }

        // Official 2.1.326 #307 / #309 & bg isolation: defense-in-depth at call() time too.
        if (isClaudeSignInFilePath(fullFilePath)) {
          throw new Error(
            `Cannot write to Claude Code sign-in file ${fullFilePath}. Sign-in files such as .credentials.json are protected from modification.`,
          )
        }
        if (isBlockedDeviceOrProcessPath(fullFilePath)) {
          throw new Error(
            `Cannot write to device or process file ${fullFilePath}.`,
          )
        }
        const isolationBlock = checkBgIsolationWriteBlock(fullFilePath, {
          agentId: deps.agentId,
          agentWorktree: deps.agentWorktree,
        })
        if (isolationBlock) {
          throw new Error(isolationBlock)
        }

        const toolPermissionContext = deps.permissions()
        const outsideWriteBlock = checkBlockWritesOutsideWorkingDirectories(
          fullFilePath,
          toolPermissionContext,
        )
        if (outsideWriteBlock !== undefined) {
          throw new Error(outsideWriteBlock)
        }

        // 2.1.323 #2023 defense-in-depth: also enforce Read deny rules at call()
        // time across all resolved path spellings (symlinks / realpath).
        if (isPathCoveredByReadDenyRule(fullFilePath, toolPermissionContext)) {
          throw new Error(FILE_READ_DENY_CANNOT_WRITE)
        }

        // Discover skills from this file's path (official 2.1.328 BJ).
        if (!isBareMode()) {
          await discoverAndActivateSkillsForFilePath(
            fullFilePath,
            dynamicSkillDirTriggers,
          )
        }

        await diagnosticTracker.beforeFileEdited(fullFilePath)

        const approved = takeApprovedFileToolPath(
          fullFilePath,
          toolUseId,
          'write',
        )
        const openedWrite = await openApprovedWrite(fullFilePath, approved, {
          createParents: true,
        })
        let openedRead: ApprovedRead | null = null
        let meta: ReturnType<typeof readFileSyncWithMetadata> | null = null
        let oldContent: string | null = null
        let contentToWrite = content
        let memdirStamped = false
        try {
          try {
            openedRead = await openApprovedRead(fullFilePath, approved)
            meta = readFileSyncWithMetadata(openedRead.ioPath)
          } catch (e) {
            if (isENOENT(e)) {
              meta = null
            } else if (e instanceof SymlinkResolutionChangedError) {
              throw e
            } else {
              // Official 2.1.319 #1740: non-ENOENT read failure on an existing file
              // is a recoverable tool error, NOT a turn-aborting refusal.
              const rawMsg = e instanceof Error ? e.message : String(e)
              const cleanMsg =
                openedWrite.ioPath !== fullFilePath
                  ? rawMsg.split(openedWrite.ioPath).join(fullFilePath)
                  : rawMsg
              const err = new Error(
                `Could not read existing file ${file_path} before overwriting: ${cleanMsg}`,
              )
              err.name = 'ToolExecutionError'
              throw err
            }
          }

          if (meta !== null) {
            const startOnlyRefusal = await checkWriteStartOnlyFile(
              fullFilePath,
              resolveToolUseContext(deps, callCtx) as StartOnlyContext,
            )
            if (startOnlyRefusal !== undefined) {
              throw new Error(startOnlyRefusal.message)
            }
            const lastWriteTime = getFileModificationTime(fullFilePath)
            const lastRead = readFileState.get(fullFilePath)
            // densable 2.1.228 #17 call-path: missing/partial may pass when the same
            // guardSkipped as validateInput would; true staleness still throws.
            if (!lastRead || lastRead.isPartialView) {
              if (
                !shouldAllowCallDespiteMissingOrPartialRead(
                  'write',
                  fullFilePath,
                  resolveToolUseContext(deps, callCtx),
                  lastRead,
                )
              ) {
                throw new Error(FILE_UNEXPECTEDLY_MODIFIED_ERROR)
              }
              // Official 2.1.334 (#473 `Vpe`): check pre-compaction compare
              // baseline (including compare-only / namedByCompaction entries)
              // so post-compact writes never overwrite outside edits.
              const preCompactRead =
                readFileState.readBeforeCompactionToCompare?.(fullFilePath) ??
                readFileState.readBeforeCompaction?.(fullFilePath)
              if (
                preCompactRead &&
                lastWriteTime > preCompactRead.timestamp &&
                !(
                  isFullEnoughFileRead(preCompactRead) &&
                  fileStateContentMatches(preCompactRead, meta.content)
                )
              ) {
                throw new Error(FILE_UNEXPECTEDLY_MODIFIED_ERROR)
              }
            } else if (
              lastWriteTime > lastRead.timestamp &&
              !(
                isFullEnoughFileRead(lastRead) &&
                fileStateContentMatches(lastRead, meta.content)
              )
            ) {
              throw new Error(FILE_UNEXPECTEDLY_MODIFIED_ERROR)
            }
          }

          if (meta?.notText && meta.notText !== 'utf16le_odd_length') {
            throw new Error(formatNonTextFileRefusal(meta.notText))
          }

          const enc = meta?.encoding ?? 'utf8'
          oldContent = meta?.content ?? null

          contentToWrite = stampNewMemoryContent(fullFilePath, content)
          memdirStamped = contentToWrite !== content
          contentToWrite = preserveBom(oldContent, contentToWrite)

          await openedWrite.recheckBeforeWrite()

          // Official 2.1.345 (#309): track file history strictly AFTER all
          // read/validation/refusal checks pass, immediately before writing,
          // so refused writes never record a rewind backup.
          if (
            fileHistoryEnabled() &&
            updateFileHistoryState &&
            parentMessage?.uuid
          ) {
            await fileHistoryTrackEdit(
              updateFileHistoryState,
              fullFilePath,
              parentMessage.uuid,
            )
          }

          writeTextContent(openedWrite.ioPath, contentToWrite, enc, 'LF')
        } finally {
          await openedRead?.close()
          await openedWrite.close()
        }

        // Official 2.1.345 (#323): after writing a file in a skills folder,
        // clear skill caches and reload so SkillTool resolves it immediately.
        if (!isBareMode()) {
          await refreshSkillsAfterFileWrite(
            fullFilePath,
            dynamicSkillDirTriggers,
          )
        }

        // Notify LSP servers about file modification (didChange) and save (didSave)
        const lspManager = getLspServerManager()
        if (lspManager) {
          // Clear previously delivered diagnostics so new ones will be shown
          clearDeliveredDiagnosticsForFile(`file://${fullFilePath}`)
          // didChange: Content has been modified
          lspManager
            .changeFile(fullFilePath, contentToWrite)
            .catch((err: Error) => {
              logForDebugging(
                `LSP: Failed to notify server of file change for ${fullFilePath}: ${err.message}`,
              )
              logError(err)
            })
          // didSave: File has been saved to disk (triggers diagnostics in TypeScript server)
          lspManager.saveFile(fullFilePath).catch((err: Error) => {
            logForDebugging(
              `LSP: Failed to notify server of file save for ${fullFilePath}: ${err.message}`,
            )
            logError(err)
          })
        }

        // Notify VSCode about the file change for diff view
        // densable EU(d, _?null:h, t): omit old when oversize
        const omitLargeOld =
          oldContent !== null &&
          oldContent.length > WRITE_OMIT_OLD_CONTENT_CHARS
        notifyVscodeFileUpdated(
          fullFilePath,
          omitLargeOld ? null : oldContent,
          contentToWrite,
        )

        // Update read timestamp, to invalidate stale writes
        readFileState.set(fullFilePath, {
          content: contentToWrite,
          timestamp: getFileModificationTime(fullFilePath),
          offset: undefined,
          limit: undefined,
        })

        // Log when writing to CLAUDE.md
        if (fullFilePath.endsWith(`${sep}CLAUDE.md`)) {
          logEvent('tengu_write_claudemd', {})
        }

        let gitDiff: ToolUseDiff | undefined
        // Official REMOTE densable for remote git-diff side channel.
        let isRemote = isRemoteEnvEnabled()
        // densable: skip remote gitDiff when omit-large (`!_`)
        if (
          isRemote &&
          !omitLargeOld &&
          getFeatureValue_CACHED_MAY_BE_STALE('tengu_quartz_lantern', false)
        ) {
          const startTime = Date.now()
          const diff = await fetchSingleFileGitDiff(fullFilePath)
          if (diff) gitDiff = diff
          logEvent('tengu_tool_use_diff_computed', {
            isWriteTool: true,
            durationMs: Date.now() - startTime,
            hasDiff: !!diff,
          })
        }

        if (oldContent) {
          // densable `_`: length>TB → empty patch + null originalFile (still wrote)
          const patch = omitLargeOld
            ? []
            : getFastPatchFromContents({
                oldContent,
                newContent: contentToWrite,
                convertTabs: true,
              })

          const data = {
            type: 'update' as const,
            filePath: file_path,
            content: contentToWrite,
            structuredPatch: patch,
            originalFile: omitLargeOld ? null : oldContent,
            userModified: userModified ?? false,
            memdirStamped,
            ...(gitDiff && { gitDiff }),
          }
          // densable wme(v, model, _?t, _?h)
          if (
            omitLargeOld ||
            (patch.length === 0 && oldContent !== contentToWrite)
          ) {
            countLinesChanged([], contentToWrite, oldContent)
          } else {
            countLinesChanged(patch)
          }

          logFileOperation({
            operation: 'write',
            tool: 'FileWriteTool',
            filePath: fullFilePath,
            type: 'update',
          })

          return {
            data,
          }
        }

        const data = {
          type: 'create' as const,
          filePath: file_path,
          content: contentToWrite,
          structuredPatch: [],
          originalFile: null,
          userModified: userModified ?? false,
          memdirStamped,
          ...(gitDiff && { gitDiff }),
        }

        // For creation of new files, count all lines as additions, right before yielding the result
        countLinesChanged([], contentToWrite)

        logFileOperation({
          operation: 'write',
          tool: 'FileWriteTool',
          filePath: fullFilePath,
          type: 'create',
        })

        return {
          data,
        }
      },
    }
  },
  mapToolResultToToolResultBlockParam(
    { filePath, type, userModified },
    toolUseID,
  ) {
    const modifiedNote = userModified ? USER_MODIFIED_NOTE : ''
    switch (type) {
      case 'create':
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: `File created successfully at: ${filePath}${modifiedNote}`,
        }
      case 'update':
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: `The file ${filePath} has been updated successfully.${modifiedNote}`,
        }
    }
  },
} satisfies ToolDef<InputSchema, Output>)

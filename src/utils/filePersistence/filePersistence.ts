/**
 * File persistence orchestrator
 *
 * This module provides the main orchestration logic for persisting files
 * at the end of each turn:
 * - BYOC mode: Upload files to Files API and collect file IDs
 * - 1P/Cloud mode: Query Files API listDirectory for file IDs (rclone handles sync)
 */

import { feature } from 'bun:bundle'
import { join, relative } from 'path'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import {
  type FilesApiConfig,
  uploadSessionFiles,
} from '../../services/api/filesApi.js'
import { getCwd } from '../cwd.js'
import { isEnvTruthy } from '../envUtils.js'
import { errorMessage } from '../errors.js'
import { logError } from '../log.js'
import { expandPath } from '../path.js'
import { getSessionIngressAuthToken } from '../sessionIngressAuth.js'
import {
  findModifiedFiles,
  getEnvironmentKind,
  logDebug,
} from './outputsScanner.js'
import {
  DEFAULT_UPLOAD_CONCURRENCY,
  type FailedPersistence,
  FILE_COUNT_LIMIT,
  type FilesPersistedEventData,
  OUTPUTS_SUBDIR,
  type PersistedFile,
  type TurnStartTime,
} from './types.js'

// Official 2.1.333 (#274 `BAr`, `UAr`, `ryn`, `syn` in `chunk-gd6s5pqh.js`):
// In cloud Cowork sessions (Linux remote without BYOC/explicit environment kind),
// Write, Edit, and NotebookEdit must refuse paths that look like the user's
// computer or a connected folder's mount path (`/mnt/...`, `$HOME/mnt/...`,
// `/sessions/<id>/mnt/...`, `/home/claude/mnt/...`) instead of writing to an
// unrelated local path and reporting a saved file.
const RAW_USER_COMPUTER_OR_MOUNT_PATH_RE =
  /^\s*(?:\/(?:Users|Volumes)\/|[A-Za-z]:[\\/]|\\\\|(?:~|\$HOME|\$\{HOME\})\/mnt\/)/
const EXPANDED_USER_COMPUTER_OR_MOUNT_PATH_RE =
  /^\/(?:users|volumes|system\/volumes|private|mnt\/[a-z]|(?:sessions\/[^/]+|root|home\/(?:claude|user))\/mnt)\//i

/**
 * Official 2.1.333 (#274 `ryn`): true when running in a cloud Cowork session
 * on Linux and `rawPath` names a user-computer path or connected folder mount
 * path (`/mnt/...`, `$HOME/mnt/...`, `/sessions/.../mnt/...`).
 */
export function isCoworkMountOrUserComputerPath(
  rawPath: string,
  opts?: {
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    expand?: (p: string) => string
  },
): boolean {
  const platform = opts?.platform ?? process.platform
  const env = opts?.env ?? process.env
  if (
    platform !== 'linux' ||
    !isEnvTruthy(env.CLAUDE_CODE_REMOTE) ||
    env.CLAUDE_CODE_ENVIRONMENT_KIND !== undefined ||
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_hazy_cosmos', true) === false
  ) {
    return false
  }
  if (RAW_USER_COMPUTER_OR_MOUNT_PATH_RE.test(rawPath)) {
    return true
  }
  const expanded = (opts?.expand ?? (p => expandPath(p)))(rawPath) ?? ''
  return EXPANDED_USER_COMPUTER_OR_MOUNT_PATH_RE.test(expanded)
}

/**
 * Official 2.1.333 (#274 `syn`): return a validation refusal (errorCode 22)
 * when Write, Edit, or NotebookEdit targets a Cowork connected-folder mount
 * path or user-computer path in a cloud Cowork session.
 */
export function refuseCoworkMountPathWrite(
  toolName: string,
  fieldName: string,
  rawPath: string,
  opts?: {
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    expand?: (p: string) => string
  },
): { result: false; message: string; errorCode: number } | null {
  if (!isCoworkMountOrUserComputerPath(rawPath, opts)) {
    return null
  }
  return {
    result: false,
    message: `${toolName} ${fieldName} starts like a path on the user's computer and was refused; nothing was written. On this session's machine that path names an unrelated file, which never reaches the user. Connected folders are under $HOME/mnt/ only in the user-side shell; save finished files under /mnt/user-data/outputs instead, or tell the user that nothing was saved on their computer.`,
    errorCode: 22,
  }
}

/**
 * Execute file persistence for modified files in the outputs directory.
 *
 * Assembles all config internally:
 * - Checks environment kind (CLAUDE_CODE_ENVIRONMENT_KIND)
 * - Retrieves session access token
 * - Requires CLAUDE_CODE_REMOTE_SESSION_ID for session ID
 *
 * @param turnStartTime - The timestamp when the turn started
 * @param signal - Optional abort signal for cancellation
 * @returns Event data, or null if not enabled or no files to persist
 */
export async function runFilePersistence(
  turnStartTime: TurnStartTime,
  signal?: AbortSignal,
): Promise<FilesPersistedEventData | null> {
  const environmentKind = getEnvironmentKind()
  if (environmentKind !== 'byoc') {
    return null
  }

  const sessionAccessToken = getSessionIngressAuthToken()
  if (!sessionAccessToken) {
    return null
  }

  const sessionId = process.env.CLAUDE_CODE_REMOTE_SESSION_ID
  if (!sessionId) {
    logError(
      new Error(
        'File persistence enabled but CLAUDE_CODE_REMOTE_SESSION_ID is not set',
      ),
    )
    return null
  }

  const config: FilesApiConfig = {
    oauthToken: sessionAccessToken,
    sessionId,
  }

  const outputsDir = join(getCwd(), sessionId, OUTPUTS_SUBDIR)

  // Check if aborted
  if (signal?.aborted) {
    logDebug('Persistence aborted before processing')
    return null
  }

  const startTime = Date.now()
  logEvent('tengu_file_persistence_started', {
    mode: environmentKind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  try {
    // environmentKind === 'byoc' is guaranteed by the early return above
    const result = await executeBYOCPersistence(
      turnStartTime,
      config,
      outputsDir,
      signal,
    )

    // Nothing to report
    if (result.files.length === 0 && result.failed.length === 0) {
      return null
    }

    const durationMs = Date.now() - startTime
    logEvent('tengu_file_persistence_completed', {
      success_count: result.files.length,
      failure_count: result.failed.length,
      duration_ms: durationMs,
      mode: environmentKind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })

    return result
  } catch (error) {
    logError(error)
    logDebug(`File persistence failed: ${error}`)

    const durationMs = Date.now() - startTime
    logEvent('tengu_file_persistence_completed', {
      success_count: 0,
      failure_count: 0,
      duration_ms: durationMs,
      mode: environmentKind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      error:
        'exception' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })

    return {
      files: [],
      failed: [
        {
          filename: outputsDir,
          error: errorMessage(error),
        },
      ],
    }
  }
}

/**
 * Execute BYOC mode persistence: scan local filesystem for modified files,
 * then upload to Files API.
 */
async function executeBYOCPersistence(
  turnStartTime: TurnStartTime,
  config: FilesApiConfig,
  outputsDir: string,
  signal?: AbortSignal,
): Promise<FilesPersistedEventData> {
  // Find modified files via local filesystem scan
  // Uses same directory structure as downloads: {cwd}/{sessionId}/outputs
  const modifiedFiles = await findModifiedFiles(turnStartTime, outputsDir)

  if (modifiedFiles.length === 0) {
    logDebug('No modified files to persist')
    return { files: [], failed: [] }
  }

  logDebug(`Found ${modifiedFiles.length} modified files`)

  if (signal?.aborted) {
    return { files: [], failed: [] }
  }

  // Enforce file count limit
  if (modifiedFiles.length > FILE_COUNT_LIMIT) {
    logDebug(
      `File count limit exceeded: ${modifiedFiles.length} > ${FILE_COUNT_LIMIT}`,
    )
    logEvent('tengu_file_persistence_limit_exceeded', {
      file_count: modifiedFiles.length,
      limit: FILE_COUNT_LIMIT,
    })
    return {
      files: [],
      failed: [
        {
          filename: outputsDir,
          error: `Too many files modified (${modifiedFiles.length}). Maximum: ${FILE_COUNT_LIMIT}.`,
        },
      ],
    }
  }

  const filesToProcess = modifiedFiles
    .map(filePath => ({
      path: filePath,
      relativePath: relative(outputsDir, filePath),
    }))
    .filter(({ relativePath }) => {
      // Security: skip files that resolve outside the outputs directory
      if (relativePath.startsWith('..')) {
        logDebug(`Skipping file outside outputs directory: ${relativePath}`)
        return false
      }
      return true
    })

  logDebug(`BYOC mode: uploading ${filesToProcess.length} files`)

  // Upload files in parallel
  const results = await uploadSessionFiles(
    filesToProcess,
    config,
    DEFAULT_UPLOAD_CONCURRENCY,
  )

  // Separate successful and failed uploads
  const persistedFiles: PersistedFile[] = []
  const failedFiles: FailedPersistence[] = []

  for (const result of results) {
    if (result.success) {
      persistedFiles.push({
        filename: result.path,
        file_id: result.fileId,
      })
    } else {
      failedFiles.push({
        filename: result.path,
        error: (result as { path: string; error: string; success: false })
          .error,
      })
    }
  }

  logDebug(
    `BYOC persistence complete: ${persistedFiles.length} uploaded, ${failedFiles.length} failed`,
  )

  return {
    files: persistedFiles,
    failed: failedFiles,
  }
}

/**
 * Execute file persistence and emit result via callback.
 * Handles errors internally.
 */
export async function executeFilePersistence(
  turnStartTime: TurnStartTime,
  signal: AbortSignal,
  onResult: (result: FilesPersistedEventData) => void,
): Promise<void> {
  try {
    const result = await runFilePersistence(turnStartTime, signal)
    if (result) {
      onResult(result)
    }
  } catch (error) {
    logError(error)
  }
}

/**
 * Check if file persistence is enabled.
 * Requires: feature flag ON, valid environment kind, session access token,
 * and CLAUDE_CODE_REMOTE_SESSION_ID.
 * This ensures only public-api/sessions users trigger file persistence,
 * not normal Claude Code CLI users.
 */
export function isFilePersistenceEnabled(): boolean {
  if (feature('FILE_PERSISTENCE')) {
    return (
      getEnvironmentKind() === 'byoc' &&
      !!getSessionIngressAuthToken() &&
      !!process.env.CLAUDE_CODE_REMOTE_SESSION_ID
    )
  }
  return false
}

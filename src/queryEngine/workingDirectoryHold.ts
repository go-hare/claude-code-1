import { randomUUID } from 'crypto'
import { realpathSync } from 'fs'
import { isAbsolute, relative, resolve as pathResolve } from 'path'
import { getSessionId, setCwdState } from 'src/bootstrap/state.js'
import type { SDKMessage } from 'src/entrypoints/agentSdkTypes.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { logForDebugging } from '../utils/debug.js'
import { setCwd } from '../utils/Shell.js'

// ---------------------------------------------------------------------------
// Official 2.1.328 #1640: Working-directory pin & approved-shell directory hold
// (`t3t`, `Lzr`, `Oxt`, `call_directory_hold`, `shellNotInApprovedDirectory`)
// ---------------------------------------------------------------------------

/** Official `t3t` (`chunk@294254613.js @3843409`). */
export class MissingWorkingDirectoryError extends Error {
  readonly path: string
  override name = 'MissingWorkingDirectoryError'

  constructor(missingPath: string) {
    super(`Path "${missingPath}" does not exist`)
    this.path = missingPath
  }
}

/** Official `Lzr` — per-session missing working directory pin state. */
export const missingWorkingDirectoryPins = new WeakMap<
  object,
  { pinned: boolean }
>()

/** Official `Oxt` — per-session map of toolUseID -> realpath verified at permission check. */
const permissionCheckedCwds = new WeakMap<object, Map<string, string>>()

function getMissingWorkingDirectoryPin(sessionKey: object): {
  pinned: boolean
} {
  let state = missingWorkingDirectoryPins.get(sessionKey)
  if (!state) {
    state = { pinned: false }
    missingWorkingDirectoryPins.set(sessionKey, state)
  }
  return state
}

export function recordPermissionCheckedCwd(
  sessionKey: object,
  toolUseID: string,
  cwdPath: string,
): string | undefined {
  let physical: string
  try {
    physical = realpathSync(cwdPath)
  } catch {
    return undefined
  }
  let map = permissionCheckedCwds.get(sessionKey)
  if (!map) {
    map = new Map<string, string>()
    permissionCheckedCwds.set(sessionKey, map)
  }
  map.set(toolUseID, physical)
  return physical
}

export function getPermissionCheckedCwd(
  sessionKey: object,
  toolUseID: string,
): string | undefined {
  return permissionCheckedCwds.get(sessionKey)?.get(toolUseID)
}

type CallDirectoryHoldOutcome =
  | { ok: true; physicalPath: string }
  | {
      ok: false
      holdReason: 'changed_before_shell' | 'gone' | 'pinned_refusal'
      message: string
    }

/**
 * Official 2.1.328 #1640 (`chunk@294254613.js @3826200`): validate that the
 * shell's current working directory still exists and still resolves to the
 * same physical directory verified at permission-check time (or refuse when
 * the session is pinned to a missing directory).
 */
export function checkCallDirectoryHold(opts: {
  cwd: string
  checkedPhysicalCwd?: string
  sessionKey?: object
  resolveRealpath?: (p: string) => string | null
}): CallDirectoryHoldOutcome {
  const resolvePath =
    opts.resolveRealpath ??
    ((p: string): string | null => {
      try {
        return realpathSync(p)
      } catch {
        return null
      }
    })
  const currentPhysical = resolvePath(opts.cwd)
  if (currentPhysical === null) {
    if (
      opts.sessionKey !== undefined &&
      missingWorkingDirectoryPins.get(opts.sessionKey)?.pinned === true
    ) {
      logForDebugging(
        `Shell CWD "${opts.cwd}" no longer exists and the session is pinned to it; refusing to run`,
        { level: 'warn' },
      )
      logEvent('tengu_shell_set_cwd', {
        success: false,
        pinned_refusal: true,
      })
      logEvent('call_directory_hold', {
        reason:
          'pinned_refusal' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return {
        ok: false,
        holdReason: 'pinned_refusal',
        message: `Working directory "${opts.cwd}" no longer exists, so shell commands cannot run until it is restored. File tools with absolute paths still work; recreate the directory (writing a file inside it recreates it), or start a new session from an existing directory.`,
      }
    }
    logEvent('call_directory_hold', {
      reason:
        'gone' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      ok: false,
      holdReason: 'gone',
      message: `Working directory "${opts.cwd}" is gone (deleted, moved, replaced by a link, or unreadable), so this command was not run. Re-issue the command if it still makes sense where the session is now.`,
    }
  }
  if (
    opts.checkedPhysicalCwd !== undefined &&
    currentPhysical !== opts.checkedPhysicalCwd
  ) {
    logForDebugging(
      `Shell exec refused: working directory "${opts.cwd}" leads elsewhere than at the command's permission check`,
      { level: 'warn' },
    )
    logEvent('call_directory_hold', {
      reason:
        'changed_before_shell' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      ok: false,
      holdReason: 'changed_before_shell',
      message: `Working directory "${opts.cwd}" no longer leads where it did when this command was permission-checked (a part of the path was replaced, or can't be examined), so this command was not run. Re-issue the command to have it checked afresh.`,
    }
  }
  return { ok: true, physicalPath: currentPhysical }
}

/**
 * Official 2.1.328 #1640 (`chunk@303112704.js @80605-85729`): when an approved
 * shell call resumes after restart carrying `askedInDirectory`, confirm that
 * the shell's current physical directory matches the approved directory under
 * `projectRoot`; otherwise deny with `label: 'shellNotInApprovedDirectory'`.
 */
export function verifyApprovedShellDirectory(opts: {
  askedInDirectory: string | undefined
  projectRoot: string | undefined
  currentCwd: string
  toolUseID: string
  resolveRealpath?: (p: string) => string | null
}):
  | { ok: true }
  | {
      ok: false
      denial: {
        behavior: 'deny'
        toolUseID: string
        message: string
        decisionReason: {
          type: 'other'
          reason: string
          label: 'shellNotInApprovedDirectory'
        }
      }
    } {
  if (opts.askedInDirectory === undefined) return { ok: true }
  const resolvePath =
    opts.resolveRealpath ??
    ((p: string): string | null => {
      try {
        return realpathSync(p)
      } catch {
        return null
      }
    })
  const deny = (noStart: boolean) => ({
    ok: false as const,
    denial: {
      behavior: 'deny' as const,
      toolUseID: opts.toolUseID,
      message: `This call was not run. Claude Code could not confirm that the shell is back in the directory where it was approved. ${
        noStart
          ? 'It does not keep track of that directory across a restart in a session that has been in a worktree.'
          : 'That directory may be gone or replaced, lie outside the directory where the session started, or be one that Claude Code needs approval to enter or is not allowed to examine.'
      } The shell's directory is ${opts.currentCwd}. If the command still makes sense, cd to the directory it was meant for and make the call again; it may need approval again.`,
      decisionReason: {
        type: 'other' as const,
        reason:
          'the shell could not be confirmed in the directory where the call was approved',
        label: 'shellNotInApprovedDirectory' as const,
      },
    },
  })
  if (!opts.projectRoot) {
    return deny(true)
  }
  const rootPhysical = resolvePath(opts.projectRoot)
  const expectedTarget = isAbsolute(opts.askedInDirectory)
    ? opts.askedInDirectory
    : pathResolve(rootPhysical ?? opts.projectRoot, opts.askedInDirectory)
  const expectedPhysical = resolvePath(expectedTarget)
  const currentPhysical = resolvePath(opts.currentCwd)
  if (!rootPhysical || !expectedPhysical || !currentPhysical) {
    return deny(false)
  }
  const relToRoot = relative(rootPhysical, expectedPhysical)
  if (relToRoot.startsWith('..') || isAbsolute(relToRoot)) {
    return deny(false)
  }
  if (currentPhysical !== expectedPhysical) {
    return deny(false)
  }
  return { ok: true }
}

/**
 * Official 2.1.328 `fa`/`ya` (`chunk@322707994.js @99356`): call `setCwd(cwd)`
 * and on missing directory pin the session instead of crashing the turn,
 * returning an informational warning SDK message on first pin.
 */
export function setCwdOrPinMissing(
  cwd: string,
  sessionKey: object,
  setCwdFn: (dir: string) => void = setCwd,
): SDKMessage | undefined {
  try {
    setCwdFn(cwd)
    const pin = missingWorkingDirectoryPins.get(sessionKey)
    if (pin !== undefined) {
      pin.pinned = false
    }
    return undefined
  } catch (err) {
    const missingPath =
      err instanceof MissingWorkingDirectoryError
        ? err.path
        : err instanceof Error
          ? err.message.match(/^Path "(.+)" does not exist$/)?.[1]
          : undefined
    if (missingPath === undefined) {
      throw err
    }
    setCwdState(missingPath)
    logForDebugging(
      `[headless] working directory ${missingPath} no longer exists; the turn starts pinned to it`,
      { level: 'warn' },
    )
    const pin = getMissingWorkingDirectoryPin(sessionKey)
    if (pin.pinned) {
      return undefined
    }
    pin.pinned = true
    try {
      logEvent('tengu_shell_set_cwd', {
        success: false,
        missing_at_turn: true,
      })
    } catch {
      // ignore telemetry failures
    }
    return {
      type: 'system',
      subtype: 'informational',
      content: `The session's working directory ${missingPath} no longer exists; shell commands cannot start there and relative file paths that use it will fail until it is restored.`,
      level: 'warning',
      session_id: getSessionId(),
      uuid: randomUUID(),
    } as unknown as SDKMessage
  }
}

import { resolve } from 'path'
import {
  getOriginalCwd,
  getSessionTrustAccepted,
} from '../../bootstrap/state.js'
import { getCwd } from '../cwd.js'
import { isEnvTruthy } from '../envUtils.js'
import {
  findCanonicalGitRootUncached,
  findGitRootUncached,
} from '../git/gitRoot.js'
import { logError } from '../log.js'
import { normalizePathForConfigKey } from '../path.js'
import { HostSlot } from '../sessionHost.js'
import type { StorageV5 } from '../storageV5/createLocalFsBackend.js'
import { getActiveConfigHost } from './hostState.js'
import {
  getProjectConfigEntryForPath,
  getProjectPathForConfig,
} from './project.js'
import type { GlobalConfig, ProjectConfig } from './schema.js'
import { enableConfigs, getGlobalConfig } from './storage.js'

const trustAcceptedByHost = new HostSlot<Set<string>>(() => new Set())

export function resetTrustDialogAcceptedCacheForTesting(): void {
  trustAcceptedByHost.of(getActiveConfigHost()).clear()
}

/**
 * Official 2.1.341 (#249): Demo mode (`IS_DEMO`) and background sessions no
 * longer bypass folder trust. They require folder trust like normal sessions
 * unless `projects["<path>"].hasTrustDialogAccepted === true` in `~/.claude.json`
 * (using `/` in Windows paths).
 */
export function requiresFolderTrustForSession(opts?: {
  isDemo?: boolean
  isBgSession?: boolean
  alreadyTrusted?: boolean
}): boolean {
  const trusted = opts?.alreadyTrusted ?? checkHasTrustDialogAccepted()
  if (trusted) return false
  // Explicitly do NOT skip trust when opts.isDemo or opts.isBgSession is true
  return true
}

/**
 * Check if the user has already accepted the trust dialog for the cwd.
 *
 * densable 2.1.232 #15 (`ged`/`yed`/`TR_`): accepting trust for a directory
 * implies trust for child paths **within the same git repository**. Nested
 * repositories (their own `.git`) do **not** inherit parent-directory trust —
 * the walk stops at the current `findGitRoot` and never crosses above it.
 *
 * @returns Whether the trust dialog has been accepted (i.e. "should not be shown")
 */
export function checkHasTrustDialogAccepted(): boolean {
  // Trust only transitions false→true during a session (never the reverse),
  // so once true we can latch it per (SessionHost, normalized originalCwd).
  // Keying by originalCwd ensures trusting `/trusted` in Session 1 never
  // auto-trusts Session 2 in `/untrusted` or `forkProject('/untrusted')` on
  // the same EmbeddedHost. false is not cached so acceptance is picked up live.
  const acceptedDirs = trustAcceptedByHost.of(getActiveConfigHost())
  const cwdKey = normalizePathForConfigKey(resolve(getOriginalCwd()))
  if (acceptedDirs.has(cwdKey)) {
    return true
  }
  if (computeTrustDialogAccepted()) {
    acceptedDirs.add(cwdKey)
    return true
  }
  return false
}

function normalizeDriveLetterForCompare(pathKey: string): string {
  // Official 2.1.341 (#238): normalize Windows separators and case consistently
  // between VS Code and terminal sessions.
  const slashed = pathKey.replace(/\\/g, '/')
  return /^[a-zA-Z]:/.test(slashed) ? slashed.toLowerCase() : slashed
}

function parentConfigPathKey(pathKey: string): string {
  if (/^[a-zA-Z]:/.test(pathKey)) {
    const trimmed = pathKey.replace(/\/+$/, '')
    const lastSlash = trimmed.lastIndexOf('/')
    if (lastSlash <= 2) {
      return `${trimmed.slice(0, 2)}/`
    }
    return trimmed.slice(0, lastSlash)
  }
  return normalizePathForConfigKey(resolve(pathKey, '..'))
}

/** Official 2.1.331 `TQn` default untrusted reason when output is not a TTY. */
export const FOLDER_NOT_TRUSTED_NON_TTY_REASON =
  "this folder isn't trusted, so no prompt could ask you to trust it"

/** Official 2.1.331 `TQn` fail-closed reason when global config cannot be read. */
export const CONFIG_UNREADABLE_TRUST_REASON =
  "Claude Code couldn't read its config, so it can't tell whether this folder is trusted"

/**
 * Official 2.1.331 `TQn(gate, storage)` (`08_config_trust_failclosed.js`):
 * Fail-closed folder trust check for non-TTY launches. Returns `undefined`
 * when the folder is trusted (or the gate is disabled). If enabling/reading
 * config throws, logs the error and returns `CONFIG_UNREADABLE_TRUST_REASON`
 * instead of assuming trust.
 */
export async function checkFolderTrustForNonTtyLaunch(options?: {
  storageV5?: StorageV5
  gateEnabled?: boolean
  enableConfigsFn?: (storageV5?: StorageV5) => Promise<void> | void
  isTrustedFn?: () => boolean
}): Promise<string | undefined> {
  let reason = FOLDER_NOT_TRUSTED_NON_TTY_REASON
  try {
    await (options?.enableConfigsFn ?? enableConfigs)(options?.storageV5)
    if (
      (options?.isTrustedFn ?? checkHasTrustDialogAccepted)() ||
      options?.gateEnabled === false
    ) {
      return undefined
    }
  } catch (err) {
    logError(err)
    reason = CONFIG_UNREADABLE_TRUST_REASON
  }
  return reason
}

/**
 * Fail-closed trust evaluation returning a structured result that distinguishes
 * an untrusted folder from an unreadable global config.
 */
export function checkFolderTrustFailClosed(options?: {
  readConfigFn?: () => GlobalConfig | undefined
  dir?: string
}):
  | { trusted: true }
  | { trusted: false; configUnreadable: boolean; reason: string } {
  if (getSessionTrustAccepted()) {
    return { trusted: true }
  }
  if (isEnvTruthy(process.env.CLAUDE_CODE_IGNORE_PERSISTED_TRUST)) {
    return {
      trusted: false,
      configUnreadable: false,
      reason: FOLDER_NOT_TRUSTED_NON_TTY_REASON,
    }
  }
  let config: GlobalConfig | undefined
  try {
    config = options?.readConfigFn ? options.readConfigFn() : getGlobalConfig()
  } catch (err) {
    logError(err)
    return {
      trusted: false,
      configUnreadable: true,
      reason: CONFIG_UNREADABLE_TRUST_REASON,
    }
  }
  if (config === undefined) {
    return {
      trusted: false,
      configUnreadable: true,
      reason: CONFIG_UNREADABLE_TRUST_REASON,
    }
  }
  const projectPath = options?.dir
    ? normalizePathForConfigKey(resolve(options.dir))
    : getProjectPathForConfig()
  const projectConfig = getProjectConfigEntryForPath(
    config.projects,
    projectPath,
  )
  if (projectConfig?.hasTrustDialogAccepted) {
    return { trusted: true }
  }
  if (walkHasTrustDialogAccepted(config, options?.dir ?? getCwd())) {
    return { trusted: true }
  }
  return {
    trusted: false,
    configUnreadable: false,
    reason: FOLDER_NOT_TRUSTED_NON_TTY_REASON,
  }
}

function computeTrustDialogAccepted(): boolean {
  // Check session-level trust (for home directory case where trust is not persisted)
  // When running from home dir, trust dialog is shown but acceptance is stored
  // in memory only. This allows hooks and other features to work during the session.
  if (getSessionTrustAccepted()) {
    return true
  }

  // #1781: When CLAUDE_CODE_IGNORE_PERSISTED_TRUST is truthy, persisted
  // project trust records do not count in this process (official `yd()`).
  if (isEnvTruthy(process.env.CLAUDE_CODE_IGNORE_PERSISTED_TRUST)) {
    return false
  }

  let config: GlobalConfig
  try {
    config = getGlobalConfig()
  } catch (err) {
    // Official 2.1.331 fail-closed trust guard: if global config cannot be read,
    // never assume the folder is trusted.
    logError(err)
    return false
  }

  // Always check where trust would be saved (git root or original cwd)
  // This is the primary location where trust is persisted by saveCurrentProjectConfig
  const projectPath = getProjectPathForConfig()
  const projectConfig = getProjectConfigEntryForPath(
    config.projects,
    projectPath,
  )
  if (projectConfig?.hasTrustDialogAccepted) {
    return true
  }

  // densable ged(or(), cwd): walk with git-root bound
  return walkHasTrustDialogAccepted(config, getCwd())
}

/**
 * densable `yed` — walk ancestors for hasTrustDialogAccepted, optionally
 * bounded by git root `gitRootKey` (normalized). When bound is set, never
 * accept trust outside that repository and stop at the root without matching.
 */
function walkHasTrustDialogAccepted(
  config: { projects?: Record<string, ProjectConfig | undefined> | null },
  dir: string,
  options?: {
    /**
     * densable v6e advisoryNoFsProbe: skip findGitRoot and walk unbounded
     * (legacy parent-inherit). Default false = densable ged (bound by git root).
     */
    advisoryNoFsProbe?: boolean
  },
): boolean {
  const resolved = resolve(dir)
  const startKey = normalizePathForConfigKey(resolved)
  let gitRootKey: string | null = null
  if (!options?.advisoryNoFsProbe) {
    // densable wgd uses rHo (uncached), not Yc — same #23 negative-cache fix
    const root = findGitRootUncached(resolved)
    if (root) {
      gitRootKey = normalizePathForConfigKey(resolve(root))
    }
  }
  return walkHasTrustDialogAcceptedBounded(config, startKey, gitRootKey)
}

/**
 * Pure densable `yed(config, pathKey, gitRootKey|null)`.
 * Exported for unit tests without filesystem git probes.
 */
export function walkHasTrustDialogAcceptedBounded(
  config: { projects?: Record<string, ProjectConfig | undefined> | null },
  startPathKey: string,
  gitRootKey: string | null,
): boolean {
  let currentPath = startPathKey
  const cmpRoot =
    gitRootKey !== null ? normalizeDriveLetterForCompare(gitRootKey) : null
  while (true) {
    const cmpCurrent = normalizeDriveLetterForCompare(currentPath)
    // densable: if bound, only consider paths inside the git root
    if (cmpRoot !== null) {
      const rootPrefix = cmpRoot.endsWith('/') ? cmpRoot : `${cmpRoot}/`
      if (cmpCurrent !== cmpRoot && !cmpCurrent.startsWith(rootPrefix)) {
        return false
      }
    }

    if (
      getProjectConfigEntryForPath(config.projects, currentPath)
        ?.hasTrustDialogAccepted
    ) {
      return true
    }

    // densable: at git root without a match — do not walk into parent repo
    if (cmpRoot !== null && cmpCurrent === cmpRoot) {
      return false
    }

    const parentPath = parentConfigPathKey(currentPath)
    if (parentPath === currentPath) {
      return false
    }
    currentPath = parentPath
  }
}

/**
 * Check trust for an arbitrary directory (not the session cwd).
 * densable `v6e`/`ged`: walks up from `dir` within the same git repository only.
 * Unlike checkHasTrustDialogAccepted, this does NOT consult session trust or
 * the memoized project path — use when the target dir differs from cwd (e.g.
 * /assistant installing into a user-typed path).
 */
export function isPathTrusted(
  dir: string,
  options?: { advisoryNoFsProbe?: boolean },
): boolean {
  // #1781: Ignore persisted trust records when CLAUDE_CODE_IGNORE_PERSISTED_TRUST is set
  if (isEnvTruthy(process.env.CLAUDE_CODE_IGNORE_PERSISTED_TRUST)) {
    return false
  }
  const config = getGlobalConfig()
  // densable aKe/W9/RYt: exact project key via I8e (uncached), then wgd
  if (!options?.advisoryNoFsProbe) {
    const key = normalizePathForConfigKey(
      findCanonicalGitRootUncached(dir) ?? resolve(dir),
    )
    if (
      getProjectConfigEntryForPath(config.projects, key)?.hasTrustDialogAccepted
    ) {
      return true
    }
  }
  return walkHasTrustDialogAccepted(config, dir, options)
}

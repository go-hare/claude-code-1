import { randomBytes } from 'crypto'
import { saveCurrentProjectConfig } from '../config.js'
import {
  exitSessionContext,
  getBootstrapSessionHost,
  hasActiveSessionAls,
  HostSlot,
} from '../sessionRoot.js'
import { stripClaudeAuthEnvVars } from '../subprocessEnv.js'
import {
  registerWorktreeSessionProvider,
  scrubGitEnvForWorktree,
} from '../worktreeGitIsolation.js'
import { buildStrictGitEnv, findCanonicalGitRoot, findGitRoot } from '../git.js'

export const VALID_WORKTREE_SLUG_SEGMENT = /^[a-zA-Z0-9._-]+$/

export const MAX_WORKTREE_SLUG_LENGTH = 64

/** densable Ijr / Mjr / Ojr — marker that we enabled worktreeConfig. */
export const ENABLED_WORKTREE_CONFIG_KEY =
  'claude.enabledWorktreeConfigExtension'

/** densable ijr — BMs per-sweep unlock cap. */
export const STALE_LOCK_RELEASE_CAP = 50

/** densable NMs — git no longer recognizes the worktree. */
export const WORKTREE_NOT_REGISTERED =
  /is not a working tree|validation failed|not a git repository: .*[\\/]\.git[\\/]worktrees[\\/]/

/** densable xne — W7 expectedResolvedPath mismatch. */
export const WORKTREE_RESOLUTION_CHANGED =
  'resolution changed since ownership verification'

/** densable Pjr — Ane/W7 hook refuse when the dir still has files. */
export const WORKTREE_UNVERIFIABLE_FILES =
  'has files but no repository to verify them against'

/** densable xjr — M4 refused. */
export const WORKTREE_UNREMOVABLE_REPARSE =
  'unremovable reparse point in the worktree'

/** densable IHt / xAt — same sentinel eq() returns. */
export const WORKTREE_UNVERIFIED_ANCESTRY = '\0unverified-ancestry'

/** densable BHt — creation marker in the per-worktree git admin dir. */
export const CLAUDE_BASE = 'CLAUDE_BASE'

/** densable fH — lock reason we wrote (`claude agent|session … (pid N)`). */
export const CLAUDE_WORKTREE_LOCK_REASON =
  /^claude (?:agent|session) .{1,255} \(pid (\d{1,10})(?: start (.{1,255}?))?(?: owner ([A-Za-z0-9._-]{1,128}))?\)$/

// Env vars to prevent git/SSH from prompting for credentials (which hangs the CLI).
// GIT_TERMINAL_PROMPT=0 prevents git from opening /dev/tty for credential prompts.
// GIT_ASKPASS='' disables askpass GUI programs.
// stdin: 'ignore' closes stdin so interactive prompts can't block.
const GIT_NO_PROMPT_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1',
  LC_ALL: 'C',
  LANGUAGE: 'C',
}

/**
 * 2.1.309 #1173 (SEA Hq): Env overrides when on-demand lazy fetching is disabled.
 */
export function getWorktreeNoLazyFetchEnv(inForce: boolean): NodeJS.ProcessEnv {
  return inForce ? { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '/' } : {}
}

/**
 * 2.1.309 #1173 (SEA oTt): Actionable hint when `git worktree add` fails
 * because `GIT_NO_LAZY_FETCH=1` prevented on-demand promisor fetching.
 */
export function formatNoLazyFetchObjectMissingHint(
  stderr: string,
  baseSha?: string,
  isSubmodule = false,
): string {
  if (
    !/lazy fetching disabled|could not fetch [0-9a-f]+ from promisor remote|transport '[^']*' not allowed/.test(
      stderr,
    )
  ) {
    return ''
  }
  const shortSha = baseSha ? baseSha.slice(0, 12) : '<the base commit>'
  if (isSubmodule) {
    return `\nThis checkout ran with git's on-demand fetching switched off, and git needed an object this repository does not have. Fetch the missing objects for commit ${shortSha} in the submodule yourself and try again.`
  }
  return `\nThis checkout ran with git's on-demand fetching switched off, and git needed an object this repository does not have. If the repository is a partial clone, fetch the missing objects for commit ${shortSha} in its main checkout yourself and try again. If it is not a partial clone, it may be damaged: check it, then try again.`
}

/**
 * densable 2.1.216 XB — every git subprocess for worktree lifecycle must scrub
 * GIT_DIR / GIT_WORK_TREE / GIT_COMMON_DIR / GIT_INDEX_FILE so a polluted parent
 * env cannot retarget the shared checkout. Extra overrides apply last (XB).
 */
export function gitWorktreeEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // 2.1.323 #2169 + 2.1.326 #342 (`Cin`): strip Claude Code sign-in tokens /
  // API keys, isolate worktree git env, and restrict PATH to absolute entries.
  return buildStrictGitEnv(extra, {
    base: stripClaudeAuthEnvVars(
      scrubGitEnvForWorktree({ ...GIT_NO_PROMPT_ENV }),
    ),
  })
}

export type WorktreeSession = {
  originalCwd: string
  worktreePath: string
  worktreeName: string
  worktreeBranch?: string
  originalBranch?: string
  /** Official 2.1.345 (#38): base branch/ref the worktree was created from (for RC Changes / Create PR). */
  baseBranch?: string
  baseRef?: string
  originalHeadCommit?: string
  sessionId: string
  tmuxSessionName?: string
  hookBased?: boolean
  /** Official 2.1.345 (#10): true when the session was launched directly inside this worktree. */
  launchedInsideWorktree?: boolean
  /**
   * densable `enteredExisting` — guest / enter into an existing tree.
   * Owner sessions that successfully `Cjr` leave this unset; guests set `true`
   * so keep/exit must not `releaseOwnWorktreeLock`.
   */
  enteredExisting?: boolean
  /** How long worktree creation took (unset when resuming an existing worktree). */
  creationDurationMs?: number
  /** True if git sparse-checkout was applied via settings.worktree.sparsePaths. */
  usedSparsePaths?: boolean
  /**
   * Official 2.1.325 #1871 — original launch project root preserved across
   * worktree entry so project skills, commands, and agents remain discoverable.
   */
  extensionRoot?: string
  /** Per-host/session owner token recorded in the git worktree lock reason. */
  lockOwnerToken?: string
}

/**
 * Official 2.1.345 (#38) — resolve the recorded origin/base branch for the
 * active worktree session so Remote Control Changes (`get_workspace_diff`) and
 * Create PR diff against the branch the worktree was made from rather than
 * always falling back to `origin/HEAD`.
 */
export function resolveWorktreeBaseBranchForDiff(
  cwd?: string,
): { baseBranch: string; baseRef?: string } | null {
  const session = getCurrentWorktreeSession()
  if (!session) return null
  if (cwd && session.worktreePath) {
    const normCwd = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
    const normWt = session.worktreePath.replace(/\\/g, '/').replace(/\/+$/, '')
    if (normCwd !== normWt && !normCwd.startsWith(`${normWt}/`)) {
      return null
    }
  }
  const baseBranch = session.baseBranch ?? session.originalBranch
  if (!baseBranch) return null
  return {
    baseBranch,
    baseRef: session.baseRef ?? session.originalHeadCommit,
  }
}

type WorktreeHostState = {
  currentWorktreeSession: WorktreeSession | null
  hostLockId: string
  ownedLockTokens: Map<string, string>
}

const fallbackWorktreeHost: object = {}

export function getActiveWorktreeHost(): object {
  try {
    const host = getBootstrapSessionHost()
    if (
      host !== null &&
      (typeof host === 'object' || typeof host === 'function')
    ) {
      return host
    }
  } catch {
    // Fall back to module-local sentinel when sessionRoot is mocked in tests
  }
  return fallbackWorktreeHost
}

const worktreeHostSlot = new HostSlot<WorktreeHostState>(() => ({
  currentWorktreeSession: null,
  hostLockId: randomBytes(6).toString('hex'),
  ownedLockTokens: new Map(),
}))

function getWorktreeHostState(): WorktreeHostState {
  return worktreeHostSlot.of(getActiveWorktreeHost())
}

export function getWorktreeHostLockId(): string {
  return getWorktreeHostState().hostLockId
}

export function getHostOwnedWorktreeLockToken(
  worktreeKey: string,
): string | undefined {
  return getWorktreeHostState().ownedLockTokens.get(worktreeKey)
}

export function setHostOwnedWorktreeLockToken(
  worktreeKey: string,
  ownerToken: string,
): void {
  getWorktreeHostState().ownedLockTokens.set(worktreeKey, ownerToken)
}

export function deleteHostOwnedWorktreeLockToken(
  worktreeKey: string,
  expectedToken?: string,
): void {
  const map = getWorktreeHostState().ownedLockTokens
  if (expectedToken === undefined || map.get(worktreeKey) === expectedToken) {
    map.delete(worktreeKey)
  }
}

export function persistActiveWorktreeSessionToProjectConfig(
  session: WorktreeSession | null,
  expectedSessionId?: string,
): void {
  // Multi-host ALS sessions isolate their worktree state in worktreeHostSlot;
  // writing to global project config would clobber concurrent hosts.
  if (hasActiveSessionAls()) {
    return
  }
  saveCurrentProjectConfig(current => {
    if (session === null) {
      if (
        expectedSessionId !== undefined &&
        current.activeWorktreeSession?.sessionId !== expectedSessionId
      ) {
        return current
      }
      return {
        ...current,
        activeWorktreeSession: undefined,
      }
    }
    return {
      ...current,
      activeWorktreeSession: session,
    }
  })
}

export function setCurrentWorktreeSession(
  session: WorktreeSession | null,
): void {
  getWorktreeHostState().currentWorktreeSession = session
}

export function getCurrentWorktreeSession(): WorktreeSession | null {
  return getWorktreeHostState().currentWorktreeSession
}

/**
 * Official 2.1.325 #1871 — return the active worktree session's preserved
 * `extensionRoot` when inside a worktree entered from the launch project root.
 */
export function getWorktreeExtensionRoot(): string | undefined {
  return getCurrentWorktreeSession()?.extensionRoot
}

/**
 * densable `Fkn` — path sits in a linked git worktree (not the main working
 * tree). Gold 2.1.251: `Fkn(e){ let t=lvt(e); return t!==null && ue(t)!==t }`
 * (`lvt` = {@link findGitRoot}; `ue` = {@link findCanonicalGitRoot}).
 *
 * Used by Q$ bg write guard to allow edits under a `git worktree add` path.
 * Do not fold bg-boot adopt (`isLinkedWorktreeCwd` / `adoptWorktreeForBgBoot`)
 * into this — adopt keeps its own cwd/canonical/Claude-worktrees gate.
 */
export function isLinkedWorktree(path: string): boolean {
  const t = findGitRoot(path)
  return t !== null && findCanonicalGitRoot(t) !== t
}

/** densable `Fkn` — alias kept for existing call sites. */
export function isLinkedGitWorktree(path: string): boolean {
  return isLinkedWorktree(path)
}

// densable 2.1.216: shell shared-checkout guard reads session via provider
// (avoids worktree ↔ worktreeGitIsolation circular import).
exitSessionContext(() => {
  registerWorktreeSessionProvider(() => getCurrentWorktreeSession())
})

/**
 * Restore the worktree session on --resume. The caller must have already
 * verified the directory exists (via process.chdir) and set the bootstrap
 * state (cwd, originalCwd).
 */
export function restoreWorktreeSession(session: WorktreeSession | null): void {
  setCurrentWorktreeSession(session)
}

export function clearActiveWorktreeSession(): void {
  const prevSessionId = getCurrentWorktreeSession()?.sessionId
  setCurrentWorktreeSession(null)
  persistActiveWorktreeSessionToProjectConfig(null, prevSessionId)
}

/** densable 2.1.248 #35 `j` — job fields used at bg-boot adopt. */
export type BgBootWorktreeJob = {
  worktreePath?: string
  worktreeHookBased?: boolean
}

export type WorktreeCreateResult =
  | {
      worktreePath: string
      worktreeBranch: string
      headCommit: string
      existed: true
      refreshed?: true
    }
  | {
      worktreePath: string
      worktreeBranch: string
      headCommit: string
      baseBranch: string
      existed: false
    }

export type WorktreeBaseSource = 'fetch_head' | 'origin_default' | 'head'

/**
 * Official 2.1.319 #1780 (`JZs` / `W3t` / `ref_target_not_plain`):
 * Reject non-regular/symlink git ref targets before creating or resetting a
 * worktree, and skip fast-resume reset when the Bash sandbox is enabled.
 */
export type WorktreeResumeSkipReason =
  | 'sandbox_confines_writes'
  | 'sandbox_set_for_checkout'
  | 'ref_target_not_plain'

export type PorcelainWorktree = {
  worktreePath: string
  lockReason?: string
}

export type WorktreeHeadState =
  | { head: 'its_branch'; commits: number | null }
  | { head: 'like_its_branch'; commits: null }
  | { head: 'another_branch'; branch: string; commits: number | null }
  | { head: 'detached'; commits: number | null }
  | { head: 'unreadable'; commits: null }
  | { head: 'not_read'; commits: number | null }

// ---------------------------------------------------------------------------
// Official 2.1.331: `CLAUDE_CODE_LAZY_WORKTREE` (`ur`) + Background Work
// Commit Warning (`lo` / `Kn`).
// ---------------------------------------------------------------------------

export const CLAUDE_CODE_LAZY_WORKTREE_ENV = 'CLAUDE_CODE_LAZY_WORKTREE'

/**
 * Official 2.1.331 `s.CLAUDE_CODE_LAZY_WORKTREE !== void 0` — returns true when
 * the host deferred materializing a worktree via `CLAUDE_CODE_LAZY_WORKTREE`.
 */
export function isLazyWorktreeEnvSet(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env[CLAUDE_CODE_LAZY_WORKTREE_ENV] !== undefined
}

/**
 * Official 2.1.331 `ur()` (`29_lazy_worktree.js`) — desktop local `/ship`
 * put-up approval is only allowed when the desktop gate is enabled, the Code
 * tab owns the session, it is neither remote nor a child session, and
 * `CLAUDE_CODE_LAZY_WORKTREE` is unset (`=== undefined`).
 */
export function isDesktopWorktreePutUpAllowed(options: {
  desktopShipFlagEnabled: boolean
  codeTabsOwnSession: boolean
  isRemote?: boolean
  isChildSession?: boolean
  env?: NodeJS.ProcessEnv
}): boolean {
  const {
    desktopShipFlagEnabled,
    codeTabsOwnSession,
    isRemote = false,
    isChildSession = false,
    env = process.env,
  } = options
  return (
    desktopShipFlagEnabled &&
    codeTabsOwnSession &&
    !isRemote &&
    !isChildSession &&
    !isLazyWorktreeEnvSet(env)
  )
}

/** Official 2.1.331 `Kn` (`30_commit_while_bg.js`) — commit blocked while background agents are active. */
export const BACKGROUND_WORK_COMMIT_WARNING =
  'Claude is still at work in the background in this session, and a commit would take along what it has half written. Once that work is done'

const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'killed'])

type CommitGuardTaskLike = {
  status: string
  type: string
  isBackgrounded?: boolean
  isObserver?: boolean
  isIdle?: boolean
}

/**
 * Official 2.1.331 `lo(taskRegistry.all())` — count non-terminal background
 * agents and background shells that may still be mutating the working tree.
 */
export function countActiveBackgroundWorkForCommit(
  tasks: Record<string, CommitGuardTaskLike>,
  options?: { includeLocalScript?: boolean },
): { agents: number; shells: number } {
  const active = Object.values(tasks).filter(
    task => !TERMINAL_TASK_STATUSES.has(task.status),
  )
  const includeLocalScript = options?.includeLocalScript ?? true
  let agents = 0
  let shells = 0
  for (const task of active) {
    if (
      (task.type === 'local_agent' &&
        task.isBackgrounded === true &&
        task.isObserver !== true) ||
      (task.type === 'in_process_teammate' && task.isIdle !== true) ||
      task.type === 'local_workflow' ||
      (includeLocalScript && task.type === 'local_script')
    ) {
      agents++
    }
    if (task.type === 'local_bash' && task.isBackgrounded === true) {
      shells++
    }
  }
  return { agents, shells }
}

/**
 * Official 2.1.331 `Kn` (`30_commit_while_bg.js`) — warn before committing
 * dirty working tree changes while background agents are still running in this
 * session.
 */
export function getBackgroundWorkCommitWarning(params: {
  isClean: boolean
  tasks: Record<string, CommitGuardTaskLike>
  hasTargetPr?: boolean
  includeLocalScript?: boolean
}): string | undefined {
  if (params.hasTargetPr === false || params.isClean) {
    return undefined
  }
  const { agents } = countActiveBackgroundWorkForCommit(params.tasks, {
    includeLocalScript: params.includeLocalScript,
  })
  return agents > 0 ? BACKGROUND_WORK_COMMIT_WARNING : undefined
}

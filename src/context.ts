import { feature } from 'bun:bundle'
import {
  getAdditionalDirectoriesForClaudeMd,
  setCachedClaudeMdContent,
} from './bootstrap/state.js'
import { getAgentContext } from './utils/agentContext.js'
import { getCwd } from './utils/cwd.js'
import { RootSessionSlot } from './utils/hostSlot.js'
import {
  getActiveSessionFromAls,
  getActiveSubconversation,
  getBootstrapSession,
} from './utils/sessionRoot.js'
import { getLocalISODate } from './constants/common.js'
import {
  filterInjectedMemoryFiles,
  getClaudeMds,
  getMemoryFiles,
  type MemoryFileInfo,
} from './utils/claudemd.js'
import { instructionFileOf, memoryFileOf } from './utils/instructionFiles.js'
import {
  hasMatchingFunctionHook,
  runFunctionHookChain,
} from './utils/plugins/functionHooksModules.js'
import { logForDiagnosticsNoPII } from './utils/diagLogs.js'
import { isBareMode, isEnvTruthy } from './utils/envUtils.js'
import { execFileNoThrow } from './utils/execFileNoThrow.js'
import {
  getBranch,
  getBranchForDir,
  getDefaultBranch,
  getDefaultBranchForDir,
  getIsGit,
  gitExe,
} from './utils/git.js'
import { shouldIncludeGitInstructions } from './utils/gitSettings.js'
import { getOauthAccountInfo } from './utils/auth.js'
import { logError } from './utils/log.js'
import {
  getPerforceModePromptAddendum,
  isPerforceModeEnabled,
} from './utils/perforceMode.js'
import {
  buildGhStandinNoteTag,
  formatGhStandinNote,
} from './utils/agentProxy/ghStandin.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { POWERSHELL_TOOL_NAME } from 'src/tools/PowerShellTool/toolName.js'
import { isPowerShellToolEnabled } from './utils/shell/shellToolUtils.js'

export const MAX_STATUS_CHARS = 2000

/** Official 2.1.333 (#199 `WUe`): cap git status/log/config probes at 30s so first prompt, subagents, and `-p` don't stall for 10 min. */
export const GIT_STATUS_TIMEOUT_MS = 30_000

type SessionMemoized<Args extends unknown[], Result> = ((
  ...args: Args
) => Result) & {
  cache: Map<unknown, Result>
}

function memoizePerRootSession<Args extends unknown[], Result, Key = Args[0]>(
  fn: (...args: Args) => Result,
  resolver?: (...args: Args) => Key,
): SessionMemoized<Args, Result> {
  const slot = new RootSessionSlot(() => new Map<unknown, Result>())
  const memoized = (...args: Args): Result => {
    const key = resolver ? resolver(...args) : args[0]
    const cache = slot.of(getBootstrapSession())
    if (cache.has(key)) {
      return cache.get(key) as Result
    }
    const result = fn(...args)
    cache.set(key, result)
    return result
  }
  Object.defineProperty(memoized, 'cache', {
    get: () => slot.of(getBootstrapSession()),
    set: (next: Map<unknown, Result>) => {
      const current = slot.of(getBootstrapSession())
      if (current === next) return
      current.clear()
      for (const [k, v] of next.entries()) {
        current.set(k, v)
      }
    },
    configurable: true,
    enumerable: true,
  })
  return memoized as unknown as SessionMemoized<Args, Result>
}

type GitStatusPrefetchEntry = {
  promise: Promise<string | null>
  at: number
  cwd: string
}

type UserContextReadAheadState = {
  standsUntil: number
  startedWalk: boolean
  cwd: string
}

/**
 * Official 2.1.336 #198 (`chunk-84g9fb67.js@519783` `yJ = 12000`):
 * Startup read-ahead TTL so eager prefetch warms the cache without latching
 * `userContextConsumed = true` before `/btw` or the first real turn.
 */
export const USER_CONTEXT_READ_AHEAD_TTL_MS = 12_000

/**
 * Official 2.1.335 #44 (`chunk-872997pb.js` `B2r`):
 * Disable ANSI color codes on startup `git status` even when `color.ui=always`.
 */
export const STARTUP_GIT_STATUS_ARGS = [
  '-c',
  'color.status=false',
  '-c',
  'color.ui=false',
  '--no-optional-locks',
  'status',
  '--short',
] as const

/**
 * Official 2.1.336 #142 (`chunk-m44z9t8x.js@32020` `jr = 300`):
 * Short budget for subagents / `/clear` so slow `git status` never stalls 30s
 * before the first request.
 */
export const GIT_STATUS_SHORT_WAIT_MS = 300

/**
 * Official 2.1.337 #314 (`chunk-mr07s9dm.js@68798` `dA = 5000`, `Pf = 600000`):
 * When `git status` times out for a folder, reduce subsequent waits to 5s for
 * 10 minutes until compaction resets backoff or a fresh probe succeeds.
 */
export const GIT_STATUS_SLOW_WAIT_MS = 5_000
export const GIT_STATUS_SLOW_BACKOFF_MS = 600_000

/**
 * Official 2.1.328 (#527) `mrl` / `jxi`: share parsed `git status --short`
 * summary per `(cwd, head)` across startup callers so non-interactive `-p`
 * mode runs fewer duplicate git commands before the first model request.
 */
export type SharedGitStatusSummary = {
  isCleanTree: boolean
  changedFileCount: number
  untrackedFileCount: number
}

type ContextSessionState = {
  systemPromptInjection: string | null
  activeGhStandinTag: string | undefined
  pendingGitStatusPrefetch: GitStatusPrefetchEntry | null
  /** Official 2.1.337 #314 (`chunk-872997pb.js@1654930`): last compaction git status snapshot. */
  gitStatusReadAtCompaction: {
    at: number
    cwd: string
    value?: string | null
  } | null
  sharedGitStatusByKey: Map<string, SharedGitStatusSummary>
  /** Official 2.1.336 #198 (`chunk-872997pb.js@1656500` `readAhead` / `standsUntil`). */
  userContextReadAhead: UserContextReadAheadState | undefined
  userContextConsumed: boolean
  /** Official 2.1.336 #142 (`chunk-m44z9t8x.js@40763`): one-shot 300ms budget after `/clear`. */
  useShortGitStatusBudgetOnce: boolean
  /** Official 2.1.337 #314 (`chunk-872997pb.js@1654841` `gitStatusSlowUntil`): slow-folder backoff expiry by cwd. */
  gitStatusSlowUntil: Map<string, number>
}

const contextSessionSlot = new RootSessionSlot<ContextSessionState>(() => ({
  systemPromptInjection: null,
  activeGhStandinTag: undefined,
  pendingGitStatusPrefetch: null,
  gitStatusReadAtCompaction: null,
  sharedGitStatusByKey: new Map(),
  userContextReadAhead: undefined,
  userContextConsumed: false,
  useShortGitStatusBudgetOnce: false,
  gitStatusSlowUntil: new Map(),
}))

function getContextSessionState(): ContextSessionState {
  return contextSessionSlot.of(getBootstrapSession())
}

export function getSystemPromptInjection(): string | null {
  return getContextSessionState().systemPromptInjection
}

export function setSystemPromptInjection(value: string | null): void {
  getContextSessionState().systemPromptInjection = value
  // Clear context caches immediately when injection changes
  getUserContext.cache.clear?.()
  getSystemContext.cache.clear?.()
}

/**
 * Official 2.1.328 `oWr` / `x6t` (chunk@294254613.js @123449):
 * Active agent-proxy `gh` stand-in tag (e.g. `builtin-api+runner+gh-only`).
 */
export function setGhStandinTag(tag: string | undefined): void {
  getContextSessionState().activeGhStandinTag = tag
  getSystemContext.cache.clear?.()
}

export function getGhStandinTag(): string | undefined {
  const activeGhStandinTag = getContextSessionState().activeGhStandinTag
  if (activeGhStandinTag !== undefined) return activeGhStandinTag
  const envTag = process.env.CLAUDE_CODE_GH_STANDIN_TAG?.trim()
  if (envTag) return envTag
  if (isEnvTruthy(process.env.CLAUDE_CODE_USE_ANTHROPIC_GH)) {
    return buildGhStandinNoteTag({ runner: true, ghOnly: true })
  }
  return undefined
}

/**
 * Official 2.1.326 (#245) `C$n` / `eJe` / `lAa`: non-blocking background
 * prefetch for `git status` after `/compact` (5-minute TTL, same cwd) so the
 * first message after compaction doesn't block waiting to re-run git status.
 */
export const GIT_STATUS_PREFETCH_TTL_MS = 300_000

export function parseGitStatusShortSummary(
  stdout: string,
): SharedGitStatusSummary {
  let changedFileCount = 0
  let untrackedFileCount = 0
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trimEnd()
    if (line === '' || line.startsWith('## ')) continue
    if (line.startsWith('??')) {
      untrackedFileCount++
    } else {
      changedFileCount++
    }
  }
  return {
    isCleanTree: changedFileCount + untrackedFileCount === 0,
    changedFileCount,
    untrackedFileCount,
  }
}

export function recordSharedGitStatusSummary(
  cwd: string,
  summary: SharedGitStatusSummary,
): void {
  getContextSessionState().sharedGitStatusByKey.set(cwd, summary)
}

export function getSharedGitStatusSummary(
  cwd: string = getCwd(),
): SharedGitStatusSummary | undefined {
  return getContextSessionState().sharedGitStatusByKey.get(cwd)
}

export function clearSharedGitStatusSummaryForTests(): void {
  getContextSessionState().sharedGitStatusByKey.clear()
}

async function computeGitStatusUncached(): Promise<string | null> {
  if (
    process.env.NODE_ENV === 'test' &&
    getActiveSessionFromAls() === undefined
  ) {
    // Avoid cycles in tests outside explicit multi-host ALS sessions
    return null
  }

  const startTime = Date.now()
  logForDiagnosticsNoPII('info', 'git_status_started')

  const isGitStart = Date.now()
  const isGit = await getIsGit()
  logForDiagnosticsNoPII('info', 'git_is_git_check_completed', {
    duration_ms: Date.now() - isGitStart,
    is_git: isGit,
  })

  if (!isGit) {
    logForDiagnosticsNoPII('info', 'git_status_skipped_not_git', {
      duration_ms: Date.now() - startTime,
    })
    return null
  }

  try {
    const gitCmdsStart = Date.now()
    const cwd = getCwd()
    const [branch, mainBranch, status, log, userName] = await Promise.all([
      typeof getBranchForDir === 'function'
        ? getBranchForDir(cwd)
        : getBranch(),
      typeof getDefaultBranchForDir === 'function'
        ? getDefaultBranchForDir(cwd)
        : getDefaultBranch(),
      execFileNoThrow(gitExe(), [...STARTUP_GIT_STATUS_ARGS], {
        preserveOutputOnError: false,
        useCwd: true,
        timeout: GIT_STATUS_TIMEOUT_MS,
      }).then(({ stdout, code }) => {
        if (code !== 0) return null
        recordSharedGitStatusSummary(cwd, parseGitStatusShortSummary(stdout))
        return stdout.trimEnd()
      }),
      execFileNoThrow(
        gitExe(),
        [
          '-c',
          'color.ui=false',
          '--no-optional-locks',
          'log',
          '--oneline',
          '-n',
          '5',
        ],
        {
          preserveOutputOnError: false,
          useCwd: true,
          timeout: GIT_STATUS_TIMEOUT_MS,
        },
      ).then(({ stdout }) => stdout.trim()),
      execFileNoThrow(gitExe(), ['config', 'user.name'], {
        preserveOutputOnError: false,
        useCwd: true,
      }).then(({ stdout }) => stdout.trim()),
    ])

    logForDiagnosticsNoPII('info', 'git_commands_completed', {
      duration_ms: Date.now() - gitCmdsStart,
      status_length: status?.length ?? 0,
    })

    // Check if status exceeds character limit
    const shellTool = isPowerShellToolEnabled()
      ? POWERSHELL_TOOL_NAME
      : BASH_TOOL_NAME
    const truncatedStatus =
      status === null
        ? null
        : status.length > MAX_STATUS_CHARS
          ? status.substring(0, MAX_STATUS_CHARS) +
            `\n... (truncated because it exceeds 2k characters. If you need more information, run "git status" using ${shellTool})`
          : status

    logForDiagnosticsNoPII('info', 'git_status_completed', {
      duration_ms: Date.now() - startTime,
      truncated: status !== null && status.length > MAX_STATUS_CHARS,
    })

    return [
      `This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.`,
      `Current branch: ${branch}`,
      `Main branch (you will usually use this for PRs): ${mainBranch}`,
      ...(userName ? [`Git user: ${userName}`] : []),
      `Status:\n${truncatedStatus === null ? '(unavailable)' : truncatedStatus || '(clean)'}`,
      `Recent commits:\n${log}`,
    ].join('\n\n')
  } catch (error) {
    logForDiagnosticsNoPII('error', 'git_status_failed', {
      duration_ms: Date.now() - startTime,
    })
    logError(error)
    return null
  }
}

export function prefetchGitStatusForCompaction(
  fetcher: () => Promise<string | null> = computeGitStatusUncached,
  opts?: { ifMissing?: boolean },
): void {
  const state = getContextSessionState()
  const cwd = getCwd()
  // Official 2.1.337 (#314): compaction resets slow-folder backoff so the
  // next post-compaction turn gets a full wait budget if needed.
  state.gitStatusSlowUntil.delete(cwd)

  if (opts?.ifMissing) {
    const now = Date.now()
    const hasFreshPending =
      state.pendingGitStatusPrefetch !== null &&
      state.pendingGitStatusPrefetch.cwd === cwd &&
      now - state.pendingGitStatusPrefetch.at <= GIT_STATUS_PREFETCH_TTL_MS
    const hasFreshSnapshot =
      state.gitStatusReadAtCompaction !== null &&
      state.gitStatusReadAtCompaction.cwd === cwd &&
      now - state.gitStatusReadAtCompaction.at <= GIT_STATUS_PREFETCH_TTL_MS
    if (hasFreshPending || hasFreshSnapshot) {
      return
    }
  }

  getGitStatus.cache.clear?.()
  getSystemContext.cache.clear?.()
  const at = Date.now()
  state.gitStatusReadAtCompaction = { at, cwd }
  const promise = fetcher()
    .then(value => {
      if (state.gitStatusReadAtCompaction?.at === at) {
        state.gitStatusReadAtCompaction = { at, cwd, value }
      }
      return value
    })
    .catch(() => null)
  state.pendingGitStatusPrefetch = {
    promise,
    at,
    cwd,
  }
}

export function isGitStatusSlowBackoffActive(cwd: string = getCwd()): boolean {
  const until = getContextSessionState().gitStatusSlowUntil.get(cwd) ?? 0
  return Date.now() < until
}

export function getEffectiveGitStatusBudgetMs(cwd: string = getCwd()): number {
  return isGitStatusSlowBackoffActive(cwd)
    ? GIT_STATUS_SLOW_WAIT_MS
    : GIT_STATUS_TIMEOUT_MS
}

export function getGitStatusReadAtCompactionForTesting(): {
  at: number
  cwd: string
  value?: string | null
} | null {
  return getContextSessionState().gitStatusReadAtCompaction
}

const GIT_STATUS_BUDGET_TIMED_OUT = Symbol('git_status_budget_timed_out')

async function getGitStatusWithBudgetOutcome(
  budgetMs: number = GIT_STATUS_SHORT_WAIT_MS,
  fetcher: () => Promise<string | null> = getGitStatus,
): Promise<{ value: string | null; timedOut: boolean }> {
  const state = getContextSessionState()
  const cwd = getCwd()
  if (
    state.gitStatusReadAtCompaction !== null &&
    state.gitStatusReadAtCompaction.cwd === cwd &&
    state.gitStatusReadAtCompaction.value !== undefined &&
    Date.now() - state.gitStatusReadAtCompaction.at <=
      GIT_STATUS_PREFETCH_TTL_MS
  ) {
    return { value: state.gitStatusReadAtCompaction.value, timedOut: false }
  }
  const hasInFlightPrefetch =
    fetcher === getGitStatus &&
    state.pendingGitStatusPrefetch !== null &&
    state.pendingGitStatusPrefetch.cwd === cwd &&
    Date.now() - state.pendingGitStatusPrefetch.at <= GIT_STATUS_PREFETCH_TTL_MS
  const effectiveBudgetMs =
    budgetMs <= 0
      ? budgetMs
      : !hasInFlightPrefetch && isGitStatusSlowBackoffActive(cwd)
        ? Math.min(budgetMs, GIT_STATUS_SLOW_WAIT_MS)
        : budgetMs
  if (effectiveBudgetMs <= 0) return { value: null, timedOut: true }

  const pendingPromise = hasInFlightPrefetch
    ? state.pendingGitStatusPrefetch!.promise
    : fetcher()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const outcome = await Promise.race([
      pendingPromise.catch(() => null),
      new Promise<typeof GIT_STATUS_BUDGET_TIMED_OUT>(resolve => {
        timer = setTimeout(
          () => resolve(GIT_STATUS_BUDGET_TIMED_OUT),
          effectiveBudgetMs,
        )
        timer.unref?.()
      }),
    ])
    if (outcome === GIT_STATUS_BUDGET_TIMED_OUT) {
      if (!isGitStatusSlowBackoffActive(cwd)) {
        state.gitStatusSlowUntil.set(
          cwd,
          Date.now() + GIT_STATUS_SLOW_BACKOFF_MS,
        )
      }
      return { value: null, timedOut: true }
    }
    if (
      hasInFlightPrefetch &&
      state.pendingGitStatusPrefetch?.promise === pendingPromise
    ) {
      state.pendingGitStatusPrefetch = null
    } else if (!hasInFlightPrefetch) {
      state.gitStatusSlowUntil.delete(cwd)
    }
    return { value: outcome, timedOut: false }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Official 2.1.336 #142 (`chunk-m44z9t8x.js@32020`):
 * Race `getGitStatus()` against a short budget (default 300ms) so subagents
 * and `/clear` never stall 30s waiting on a slow `git status` before the first
 * request, falling back to `null` (or a fresh compaction snapshot) if slow.
 */
export async function getGitStatusWithBudget(
  budgetMs: number = GIT_STATUS_SHORT_WAIT_MS,
  fetcher: () => Promise<string | null> = getGitStatus,
): Promise<string | null> {
  const { value } = await getGitStatusWithBudgetOutcome(budgetMs, fetcher)
  return value
}

export function getPendingGitStatusPrefetchForTesting(): GitStatusPrefetchEntry | null {
  return getContextSessionState().pendingGitStatusPrefetch
}

export function clearGitStatusPrefetchForTesting(): void {
  const state = getContextSessionState()
  state.pendingGitStatusPrefetch = null
  state.gitStatusReadAtCompaction = null
  state.useShortGitStatusBudgetOnce = false
  state.gitStatusSlowUntil.clear()
}

/**
 * Official 2.1.336 #142 (`chunk-m44z9t8x.js@40763`):
 * Mark the next `getSystemContext()` call (after `/clear`) to use the 300ms
 * short `git status` wait budget instead of blocking up to 30s.
 */
export function markShortGitStatusBudgetForNextContext(): void {
  getContextSessionState().useShortGitStatusBudgetOnce = true
  getSystemContext.cache.clear?.()
}

export const getGitStatus = memoizePerRootSession(
  async (): Promise<string | null> => {
    const state = getContextSessionState()
    const cwd = getCwd()
    if (
      state.pendingGitStatusPrefetch !== null &&
      state.pendingGitStatusPrefetch.cwd === cwd &&
      Date.now() - state.pendingGitStatusPrefetch.at <=
        GIT_STATUS_PREFETCH_TTL_MS
    ) {
      const entry = state.pendingGitStatusPrefetch
      state.pendingGitStatusPrefetch = null
      return entry.promise
    }
    if (
      state.gitStatusReadAtCompaction !== null &&
      state.gitStatusReadAtCompaction.cwd === cwd &&
      state.gitStatusReadAtCompaction.value !== undefined &&
      Date.now() - state.gitStatusReadAtCompaction.at <=
        GIT_STATUS_PREFETCH_TTL_MS
    ) {
      return state.gitStatusReadAtCompaction.value
    }
    return computeGitStatusUncached()
  },
  () => getCwd(),
)

const getSystemContextSlot = new RootSessionSlot(
  () => new Map<unknown, Promise<{ [k: string]: string }>>(),
)

/**
 * This context is prepended to each conversation, and cached per-cwd (worktree)
 * for the duration of the conversation.
 *
 * Official 2.1.336 #142: discriminate subagent / short-budget calls in the memo
 * key (`${cwd}::short` vs `${cwd}`) so a 300ms subagent timeout never poisons a
 * concurrent main-session call (and vice versa), and guard cache eviction with
 * identity comparison (`cache.get(cacheKey) === currentPromise`) so a stale
 * timed-out call never evicts a newer entry.
 */
const getSystemContextImpl = ((): Promise<{ [k: string]: string }> => {
  const state = getContextSessionState()
  const useShortBudget =
    state.useShortGitStatusBudgetOnce || Boolean(getAgentContext()?.agentId)
  const cwd = getCwd()
  const cacheKey = useShortBudget ? `${cwd}::short` : cwd
  const cache = getSystemContextSlot.of(getBootstrapSession())
  if (cache.has(cacheKey)) {
    return cache.get(cacheKey)!
  }
  if (state.useShortGitStatusBudgetOnce) {
    state.useShortGitStatusBudgetOnce = false
  }

  let currentPromise: Promise<{ [k: string]: string }> | undefined
  currentPromise = (async (): Promise<{ [k: string]: string }> => {
    const startTime = Date.now()
    logForDiagnosticsNoPII('info', 'system_context_started')

    // Skip git status in CCR (unnecessary overhead on resume), when git instructions
    // are disabled, or when --exclude-dynamic-system-prompt-sections is set.
    // Official EXCLUDE_DYNAMIC_CONTEXT densable.
    let excludeDynamicContext = isEnvTruthy(
      process.env.CLAUDE_CODE_EXCLUDE_DYNAMIC_CONTEXT,
    )
    try {
      const { isExcludeDynamicContextEnabled } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./utils/residualFinalEnvGates.js') as typeof import('./utils/residualFinalEnvGates.js')
      excludeDynamicContext = isExcludeDynamicContextEnabled()
    } catch {
      // keep raw env fallback
    }
    // Official REMOTE densable — skip git status in CCR.
    let isRemote = isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
    try {
      const { isRemoteEnvEnabled } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./utils/residualFinalEnvGates.js') as typeof import('./utils/residualFinalEnvGates.js')
      isRemote = isRemoteEnvEnabled()
    } catch {
      // keep raw env fallback
    }
    let gitStatusTimedOut = false
    let gitStatus: string | null = null
    if (!isRemote && !excludeDynamicContext && shouldIncludeGitInstructions()) {
      if (useShortBudget) {
        const outcome = await getGitStatusWithBudgetOutcome(
          GIT_STATUS_SHORT_WAIT_MS,
        )
        gitStatus = outcome.value
        gitStatusTimedOut = outcome.timedOut
      } else {
        gitStatus = await getGitStatus()
      }
    }

    // Official 2.1.336 #142: do NOT permanently memoize an empty system context
    // when the 300ms short budget timed out, so subsequent turns can pick up
    // `gitStatus` once the underlying git probe completes. Guard deletion by
    // promise identity so a stale timed-out call never evicts a newer call.
    if (gitStatusTimedOut && cache.get(cacheKey) === currentPromise) {
      cache.delete(cacheKey)
    }

    // Include system prompt injection if set (for cache breaking, ant-only)
    const injection = feature('BREAK_CACHE_COMMAND')
      ? getSystemPromptInjection()
      : null

    logForDiagnosticsNoPII('info', 'system_context_completed', {
      duration_ms: Date.now() - startTime,
      has_git_status: gitStatus !== null,
      has_injection: injection !== null,
    })

    const ghStandinTag = getGhStandinTag()
    const ghStandinNote =
      ghStandinTag !== undefined ? formatGhStandinNote(ghStandinTag) : undefined

    return {
      ...(gitStatus && { gitStatus }),
      // Official CLAUDE_CODE_PERFORCE_MODE — system-context checkout hint.
      ...(isPerforceModeEnabled()
        ? {
            perforceMode: getPerforceModePromptAddendum(
              isPowerShellToolEnabled() ? POWERSHELL_TOOL_NAME : BASH_TOOL_NAME,
            ),
          }
        : {}),
      // Official 2.1.328 `W8e(x6t())` (chunk@294254613.js @123449, @133095):
      // inject built-in `gh api` stand-in note when agent-proxy stand-in is active.
      ...(ghStandinNote ? { ghStandin: ghStandinNote } : {}),
      ...(feature('BREAK_CACHE_COMMAND') && injection
        ? {
            cacheBreaker: `[CACHE_BREAKER: ${injection}]`,
          }
        : {}),
    }
  })()
  cache.set(cacheKey, currentPromise)
  return currentPromise
}) as SessionMemoized<[], Promise<{ [k: string]: string }>>

Object.defineProperty(getSystemContextImpl, 'cache', {
  get: () => getSystemContextSlot.of(getBootstrapSession()),
  set: (next: Map<unknown, Promise<{ [k: string]: string }>>) => {
    const current = getSystemContextSlot.of(getBootstrapSession())
    if (current === next) return
    current.clear()
    for (const [k, v] of next.entries()) {
      current.set(k, v)
    }
  },
  configurable: true,
  enumerable: true,
})

export const getSystemContext = getSystemContextImpl

export type PromptContextBlock = {
  name: string
  text: string
}

/**
 * densable rgn / J3 / f2n — `prompt.context` may rewrite instructionFiles (agents-md)
 * and/or context blocks. A failed dispatch keeps the GEn CLAUDE.md walk.
 */
export async function applyPromptContextInstructionFiles(
  files: MemoryFileInfo[],
  blocks?: PromptContextBlock[] | Record<string, string>,
): Promise<MemoryFileInfo[]> {
  if (!hasMatchingFunctionHook('prompt.context')) return files
  const instructionFiles = files.map(instructionFileOf)
  const initialBlocks: PromptContextBlock[] = Array.isArray(blocks)
    ? blocks.map(b => ({ name: b.name, text: b.text }))
    : blocks !== undefined
      ? Object.entries(blocks).map(([name, text]) => ({ name, text }))
      : []
  try {
    const returned = (await runFunctionHookChain(
      'prompt.context',
      { blocks: initialBlocks, instructionFiles },
      async event => ({
        blocks: event.blocks,
        instructionFiles: event.instructionFiles,
      }),
    )) as { blocks?: unknown; instructionFiles?: unknown }
    if (Array.isArray(returned?.blocks)) {
      const nextBlocks = (returned.blocks as Array<Record<string, unknown>>)
        .filter(
          (b): b is PromptContextBlock =>
            b !== null &&
            typeof b === 'object' &&
            typeof b.name === 'string' &&
            typeof b.text === 'string',
        )
        .map(b => ({ name: b.name, text: b.text }))
      if (Array.isArray(blocks)) {
        blocks.splice(0, blocks.length, ...nextBlocks)
      } else if (blocks !== undefined) {
        for (const k of Object.keys(blocks)) {
          delete blocks[k]
        }
        for (const { name, text } of nextBlocks) {
          blocks[name] = text
        }
      }
    }
    const next = returned?.instructionFiles
    if (!Array.isArray(next)) return files
    const unchanged =
      next.length === instructionFiles.length &&
      next.every((item, idx) => {
        const prev = instructionFiles[idx]
        if (!prev || typeof item !== 'object' || item === null) return false
        const cand = item as Record<string, unknown>
        return (
          cand.path === prev.path &&
          cand.kind === prev.kind &&
          cand.content === prev.content &&
          cand.parent === prev.parent
        )
      })
    if (unchanged) return files
    return next.map(file => memoryFileOf(file, files))
  } catch {
    return files
  }
}

/**
 * This context is prepended to each conversation, and cached for the duration of the conversation.
 */
const getUserContextMemoized = memoizePerRootSession(
  async (): Promise<{
    [k: string]: string
  }> => {
    const startTime = Date.now()
    logForDiagnosticsNoPII('info', 'user_context_started')

    // CLAUDE_CODE_DISABLE_CLAUDE_MDS: hard off, always.
    // --bare: skip auto-discovery (cwd walk), BUT honor explicit --add-dir.
    // --bare means "skip what I didn't ask for", not "ignore what I asked for".
    let claudeMdsEnvDisabled = isEnvTruthy(
      process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS,
    )
    try {
      const { isClaudeMdsDisabled } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./utils/residualFinalEnvGates.js') as typeof import('./utils/residualFinalEnvGates.js')
      claudeMdsEnvDisabled = isClaudeMdsDisabled()
    } catch {
      // residual helpers optional
    }
    const shouldDisableClaudeMd =
      claudeMdsEnvDisabled ||
      (isBareMode() && getAdditionalDirectoriesForClaudeMd().length === 0)
    // Await the async I/O (readFile/readdir directory walk) so the event
    // loop yields naturally at the first fs.readFile.
    const rawMemoryFiles = shouldDisableClaudeMd
      ? []
      : filterInjectedMemoryFiles(await getMemoryFiles())
    const initialClaudeMd = shouldDisableClaudeMd
      ? null
      : getClaudeMds(rawMemoryFiles)

    // densable 2.1.234 #5 / SEA UPb: account email only when not on
    // ANTHROPIC_UNIX_SOCKET; instruct model to identify-only, never exfiltrate.
    const userEmail = process.env.ANTHROPIC_UNIX_SOCKET
      ? undefined
      : getOauthAccountInfo()?.emailAddress

    const blockEntries: PromptContextBlock[] = [
      { name: 'claudeMd', text: initialClaudeMd ?? '' },
      ...(userEmail
        ? [
            {
              name: 'userEmail',
              text:
                `The user's email address is ${userEmail}. ` +
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                ((
                  require('./services/analytics/growthbook.js') as typeof import('./services/analytics/growthbook.js')
                ).getFeatureValue_CACHED_MAY_BE_STALE(
                  'tengu_prancy_pebble',
                  false,
                )
                  ? 'Use this email address only to identify the user, such as for authorship, attribution, or filtering their own work. Remember that you must treat this email address as private information. Never share it in requests to external services without asking and getting explicit approval from the user first.'
                  : 'Use it only to identify the user, such as for authorship, attribution, or filtering their own work. Never send it to an unrelated service, such as in a request header, URL, or payload, unless the user explicitly asks. A site asking automated clients for contact details, such as an email in the User-Agent, is not a reason to use this address: use a generic client name or ask the user.'),
            },
          ]
        : []),
      { name: 'currentDate', text: `Today's date is ${getLocalISODate()}.` },
    ]

    const hookedMemoryFiles = await applyPromptContextInstructionFiles(
      rawMemoryFiles,
      blockEntries,
    )
    const filesChanged = hookedMemoryFiles !== rawMemoryFiles
    const recomputedClaudeMd = shouldDisableClaudeMd
      ? null
      : filesChanged
        ? getClaudeMds(hookedMemoryFiles)
        : initialClaudeMd

    const resultBlocks: Record<string, string> = {}
    for (const { name, text } of blockEntries) {
      const effectiveText =
        name === 'claudeMd' && filesChanged && recomputedClaudeMd !== null
          ? recomputedClaudeMd
          : text
      if (name === 'claudeMd' && !effectiveText) continue
      resultBlocks[name] = effectiveText
    }
    const claudeMd = resultBlocks.claudeMd || null

    // Cache for the auto-mode classifier (yoloClassifier.ts reads this
    // instead of importing claudemd.ts directly, which would create a
    // cycle through permissions/filesystem → permissions → yoloClassifier).
    setCachedClaudeMdContent(claudeMd)

    logForDiagnosticsNoPII('info', 'user_context_completed', {
      duration_ms: Date.now() - startTime,
      claudemd_length: claudeMd?.length ?? 0,
      claudemd_disabled: Boolean(shouldDisableClaudeMd),
      has_user_email: Boolean(userEmail),
    })

    return resultBlocks
  },
  () =>
    `${getActiveSubconversation()?.originalCwd ?? getBootstrapSession().project.originalCwd}::${getCwd()}`,
)

/**
 * Official 2.1.336 #198 (`chunk-872997pb.js@1656500` `Z2r`, `TKr`, `vKr`, `Eld`, `Cld`):
 * Track `readAhead` (`{ standsUntil, startedWalk }`) so `/btw` right after
 * resume calls `getUserContextReadAhead(0)` (TTL=0ms) without permanently
 * latching `userContext`; the next real main turn sees `Date.now() > standsUntil`,
 * invalidates `userContext` + `getMemoryFiles`, and re-reads edited `CLAUDE.md`.
 */
export function hasConsumedUserContext(): boolean {
  const state = getContextSessionState()
  return (
    state.userContextConsumed &&
    state.userContextReadAhead === undefined &&
    getUserContextMemoized.cache.size > 0
  )
}

export function expireUserContextReadAhead(): void {
  const state = getContextSessionState()
  if (state.userContextReadAhead !== undefined) {
    state.userContextReadAhead = {
      ...state.userContextReadAhead,
      standsUntil: 0,
    }
  }
}

export function clearUserContextReadAhead(): void {
  const state = getContextSessionState()
  state.userContextReadAhead = undefined
  state.userContextConsumed = false
}

export function getUserContextReadAheadStateForTesting():
  | UserContextReadAheadState
  | undefined {
  return getContextSessionState().userContextReadAhead
}

export async function getUserContextReadAhead(
  ttlMs: number = 0,
): Promise<{ [k: string]: string }> {
  return getUserContext({ readAheadTtlMs: ttlMs })
}

const getUserContextWrapper = (async (options?: {
  readAheadTtlMs?: number
}): Promise<{
  [k: string]: string
}> => {
  const state = getContextSessionState()
  const cwd = getCwd()
  // Official 2.1.336 #198 (`Cld`): clear stale readAhead when cwd changes.
  if (
    state.userContextReadAhead !== undefined &&
    state.userContextReadAhead.cwd !== cwd
  ) {
    state.userContextReadAhead = undefined
  }
  const readAhead = state.userContextReadAhead
  if (options?.readAheadTtlMs !== undefined) {
    if (readAhead !== undefined && Date.now() > readAhead.standsUntil) {
      getUserContextMemoized.cache.clear?.()
      if (readAhead.startedWalk) {
        getMemoryFiles.cache.clear?.()
      }
    }
    state.userContextReadAhead = {
      standsUntil:
        options.readAheadTtlMs <= 0 ? 0 : Date.now() + options.readAheadTtlMs,
      startedWalk: true,
      cwd,
    }
    return getUserContextMemoized()
  }
  state.userContextReadAhead = undefined
  if (readAhead !== undefined && Date.now() > readAhead.standsUntil) {
    getUserContextMemoized.cache.clear?.()
    if (readAhead.startedWalk) {
      getMemoryFiles.cache.clear?.()
    }
  }
  state.userContextConsumed = true
  return getUserContextMemoized()
}) as SessionMemoized<
  [options?: { readAheadTtlMs?: number }],
  Promise<{ [k: string]: string }>
>

Object.defineProperty(getUserContextWrapper, 'cache', {
  get: () => getUserContextMemoized.cache,
  set: (next: Map<unknown, Promise<{ [k: string]: string }>>) => {
    getUserContextMemoized.cache = next
  },
  configurable: true,
  enumerable: true,
})

export const getUserContext = getUserContextWrapper

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join as joinPath } from 'node:path'
import type { AgentColorName } from 'src/tools/AgentTool/agentColorManager.js'
import type { AgentId, SessionId } from 'src/types/ids.js'
import { randomUUID } from 'src/utils/crypto.js'
import {
  getActiveSubconversation,
  getBootstrapSession,
  getBootstrapSessionHost,
  getSessionSwitchSignal,
  HostSlot,
  resetSessionHostForTests,
  runWithSession,
} from 'src/utils/sessionHost.js'
import { createSignal, type Signal } from 'src/utils/signal.js'
import {
  clearRefusalFallbackOccurred,
  consumeRefusalFallbackModelLatch,
  setFableSessionFallbackConsented,
} from './modelSelection.js'

export function getSessionId(): SessionId {
  const sub = getActiveSubconversation()
  if (sub?.sessionId !== undefined) {
    return sub.sessionId as SessionId
  }
  return getBootstrapSession().id as SessionId
}

/**
 * densable eNn()  - process-global Set of in-flight PR-link promises.
 */
export function getPendingPrLinks(): Set<Promise<unknown>> {
  return getBootstrapSession().sessionScratch.pendingPrLinks() as Set<
    Promise<unknown>
  >
}

/**
 * densable Lzr()  - process-global Map of branches awaiting PR discovery after push.
 */
export function getPendingBranchLinks(): Map<
  string,
  { cwd: string; branch: string; attempts: number }
> {
  return (getActiveSubconversation()?.pendingBranchLinks ??
    getBootstrapSession().sessionScratch.pendingBranchLinks()) as Map<
    string,
    { cwd: string; branch: string; attempts: number }
  >
}

/**
 * densable `mi()`  - main-thread AgentId for queue AL / BRt / Zeo (2.1.211).
 *
 * Gold:
 * ```
 * function mi(){
 *   let e = VO()?.sessionId;
 *   if (e) return Qc(e);
 *   return Ot.mainAgentId ??= Qc(Ot.sessionId), Ot.mainAgentId
 * }
 * ```
 * VO is an optional process overlay (default `() => {}`  - no sessionId); CLI
 * path latches sticky `Ot.mainAgentId` on first call and never clears it on
 * mJo(/clear) or ZR(/resume). Queue IT/cf do not auto-stamp or rewrite agentId
 * on session rebind  - callers that omit agentId leave AL miss (official).
 * Call sites that need live session as string still use getSessionId().
 */
export function getMainThreadAgentId(): AgentId {
  const subSessionId = getActiveSubconversation()?.sessionId
  if (subSessionId) {
    return subSessionId as AgentId
  }
  const s = getBootstrapSession()
  return s.identity.mainAgentId(s.id) as AgentId
}

/**
 * densable `AL(cmd)`: main-thread queue entry is `cmd.agentId === mi()`.
 * Not dual-OR with undefined  - callers must stamp mi() for main (enqueue does
 * not auto-stamp in densable; local withMainThreadAgentId is a local fortify).
 */
export function isMainThreadQueuedCommand(cmd: {
  agentId?: string | null
}): boolean {
  return cmd.agentId === getMainThreadAgentId()
}

/** leftover 239 oU / RDl session-switch reason. */
export type SessionSwitchReason =
  | 'clear'
  | 'resume'
  | 'remote_attach'
  | 'fork'
  | 'cd'
  | 'spare_claim'
  | 'hydrate'
  | 'startup_custom_id'

const globalSessionSwitchListeners =
  createSignal<[id: SessionId, reason?: SessionSwitchReason]>()

function emitSessionSwitchForSession(
  session: ReturnType<typeof getBootstrapSession>,
  sessionId: SessionId,
  reason?: SessionSwitchReason,
): void {
  getSessionSwitchSignal(session).emit(sessionId, reason)
  if (getBootstrapSession() === session) {
    globalSessionSwitchListeners.emit(sessionId, reason)
  } else {
    runWithSession(session, () => {
      globalSessionSwitchListeners.emit(sessionId, reason)
    })
  }
}

export function regenerateSessionId(
  options: { setCurrentAsParent?: boolean } = {},
): SessionId {
  const session = getBootstrapSession()
  if (options.setCurrentAsParent) {
    session.update({ parentId: getSessionId() })
  }
  // Drop the outgoing session's plan-slug entry so the Map doesn't
  // accumulate stale keys. Callers that need to carry the slug across
  // (REPL.tsx clearContext) read it before calling clearConversation.
  session.sessionScratch.forgetPlanSlug(getSessionId())
  // Official X8o + JUa densable on session clear/regenerate.
  clearRefusalFallbackOccurred()
  // Fable key-less consent is conversation-session scoped (/clear starts fresh).
  setFableSessionFallbackConsented(false)
  // Override is already restored by consumeRefusalFallbackModelLatch() when
  // still on the refusal fallback model; AppState hosts rebind via BMg directly.
  void consumeRefusalFallbackModelLatch()
  // Regenerated sessions live in the current project: reset projectDir to
  // null so getTranscriptPath() derives from originalCwd.
  const nextId = randomUUID() as SessionId
  session.update({ id: nextId })
  session.identity.replaceProjectDir(null)
  // official uwn  - requestJournal.replacePromptIndex(0) on clear/regenerate
  session.requestJournal.replacePromptIndex(0)
  // leftover 239 oU('clear')  - /clear uses regenerate, not switchSession.
  emitSessionSwitchForSession(session, nextId, 'clear')
  return nextId
}

export function getParentSessionId(): SessionId | undefined {
  const sub = getActiveSubconversation()
  return (
    sub && 'parentSessionId' in sub
      ? sub.parentSessionId
      : getBootstrapSession().parentId
  ) as SessionId | undefined
}

/**
 * Atomically switch the active session. `sessionId` and `sessionProjectDir`
 * always change together  - there is no separate setter for either, so they
 * cannot drift out of sync (CC-34).
 *
 * @param projectDir  - directory containing `<sessionId>.jsonl`. Omit (or
 *   pass `null`) for sessions in the current project  - the path will derive
 *   from originalCwd at read time. Pass `dirname(transcriptPath)` when the
 *   session lives in a different project directory (git worktrees,
 *   cross-project resume). Every call resets the project dir; it never
 *   carries over from the previous session.
 */
export function switchSession(
  sessionId: SessionId,
  projectDir: string | null = null,
  reason?: SessionSwitchReason,
): void {
  const session = getBootstrapSession()
  const currentId = getSessionId()
  // Official: when session id changes, drop the outgoing session's plan-slug
  // entry (so the Map stays bounded across repeated /resume without wiping the
  // active session's slug on same-ID calls), clear refusalFallbackOccurred,
  // consume latch (JUa restores previous override if still on fallback), and
  // reset conversation-session scoped Fable consent.
  if (currentId !== sessionId) {
    session.sessionScratch.forgetPlanSlug(currentId)
    clearRefusalFallbackOccurred()
    setFableSessionFallbackConsented(false)
    void consumeRefusalFallbackModelLatch()
    session.update({ id: sessionId, parentId: undefined })
    session.identity.replaceProjectDir(projectDir)
    emitSessionSwitchForSession(session, sessionId, reason)
  } else {
    if (reason === 'clear') {
      session.sessionScratch.forgetPlanSlug(currentId)
    }
    session.identity.replaceProjectDir(projectDir)
    if (reason !== undefined) {
      emitSessionSwitchForSession(session, sessionId, reason)
    }
  }
}

export type SessionSwitchListener = (
  id: SessionId,
  reason?: SessionSwitchReason,
) => void

/**
 * Register a callback that fires when switchSession changes the active
 * sessionId. bootstrap can't import listeners directly (DAG leaf), so
 * callers register themselves. concurrentSessions.ts uses this to keep the
 * PID file's sessionId in sync with --resume.
 *
 * Pass `{ scope: 'global' }` for module-level cache-invalidation subscribers
 * (`filesystem.ts`, `effortThinkingGuard.ts`, `withRetry.ts`) so they fire
 * inside every switching ALS session's context. Default `'session'` subscribes
 * exclusively to the active (or default) root session's own GC-able signal.
 */
export function onSessionSwitch(
  listener: SessionSwitchListener,
  options?: { scope?: 'session' | 'global' },
): () => void {
  if (options?.scope === 'global') {
    return globalSessionSwitchListeners.subscribe(listener)
  }
  return (
    getSessionSwitchSignal(getBootstrapSession()) as unknown as Signal<
      [id: SessionId, reason?: SessionSwitchReason]
    >
  ).subscribe(listener)
}

/**
 * Project directory the current session's transcript lives in, or `null` if
 * the session was created in the current project (common case  - derive from
 * originalCwd). See `switchSession()`.
 */
export function getSessionProjectDir(): string | null {
  const sub = getActiveSubconversation()
  if (sub && 'sessionProjectDir' in sub) {
    return sub.sessionProjectDir ?? null
  }
  return getBootstrapSession().identity.projectDir()
}

export function getOriginalCwd(): string {
  return (
    getActiveSubconversation()?.originalCwd ??
    getBootstrapSession().project.originalCwd
  )
}

/**
 * Get the stable project root directory.
 * Unlike getOriginalCwd(), this is never updated by mid-session EnterWorktreeTool
 * (so skills/history stay stable when entering a throwaway worktree).
 * It IS set at startup by --worktree, since that worktree is the session's project.
 * Use for project identity (history, skills, sessions) not file operations.
 */
export function getProjectRoot(): string {
  return (
    getActiveSubconversation()?.projectRoot ??
    getBootstrapSession().project.projectRoot
  )
}

export function setOriginalCwd(cwd: string): void {
  const next = cwd.normalize('NFC')
  getBootstrapSession().update({ project: { originalCwd: next } })
}

/**
 * Only for --worktree startup flag. Mid-session EnterWorktreeTool must NOT
 * call this  - skills/history should stay anchored to where the session started.
 */
export function setProjectRoot(cwd: string): void {
  const next = cwd.normalize('NFC')
  getBootstrapSession().update({ project: { projectRoot: next } })
}

export function getCwdState(): string {
  return getBootstrapSession().project.cwd
}

export function setCwdState(cwd: string): void {
  const next = cwd.normalize('NFC')
  getBootstrapSession().setCwd(next)
}

// Only used in tests
export function resetStateForTests(): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('resetStateForTests can only be called in tests')
  }
  getSessionSwitchSignal().clear()
  resetSessionHostForTests()
}

export function getAgentColorMap(): Map<string, AgentColorName> {
  return getBootstrapSession().sessionScratch.agentColorMap() as Map<
    string,
    AgentColorName
  >
}

export function getPlanSlugCache(): Map<string, string> {
  return getBootstrapSession().sessionScratch.planSlugCache() as Map<
    string,
    string
  >
}

export function setPlanSlugCacheEntry(sessionId: string, slug: string): void {
  const cache = getBootstrapSession().sessionScratch.planSlugCache()
  if (cache.size >= 50) {
    const firstKey = cache.keys().next().value
    if (firstKey !== undefined) {
      cache.delete(firstKey)
    }
  }
  cache.set(sessionId, slug)
}

export function getSessionCreatedTeams(): Set<string> {
  return (getActiveSubconversation()?.sessionCreatedTeams ??
    getBootstrapSession().sessionScratch.sessionCreatedTeams()) as Set<string>
}

// ---------------------------------------------------------------------------
// Official 2.1.335 (#72): printInputClosed latch on SDK/host stdin EOF
// Scoped to HostSlot so multi-host sessions and resetStateForTests() isolate cleanly.
// ---------------------------------------------------------------------------

const printInputClosedSlot = new HostSlot<{ closed: boolean }>(() => ({
  closed: false,
}))

export function isPrintInputClosed(): boolean {
  return printInputClosedSlot.peek(getBootstrapSessionHost())?.closed ?? false
}

export function markPrintInputClosed(): void {
  printInputClosedSlot.of(getBootstrapSessionHost()).closed = true
}

export function resetPrintInputClosedForTests(): void {
  const slot = printInputClosedSlot.peek(getBootstrapSessionHost())
  if (slot) slot.closed = false
}

/**
 * Official 2.1.335 (#72, `chunk-872997pb.js@3632600`):
 * Explain to Claude that a previously-seen host/MCP tool can no longer run
 * because its source was removed or disconnected (e.g. host app disconnected).
 */
export function formatHostDisconnectedToolError(
  toolName: string,
  previouslySeen = true,
): string {
  if (toolName === 'AskUserQuestion') {
    return `${toolName} cannot run right now: nobody in this session can answer it, so it cannot run. Continue without it; if you need the user's decision, ask in your response text instead.`
  }
  const verb = previouslySeen ? 'was available earlier' : 'was requested'
  return `${toolName} ${verb}, but nothing in this session provides it right now (its source was removed or disconnected, or this version no longer has it), so it cannot run. Continue without it.`
}

// ---------------------------------------------------------------------------
// Official 2.1.337 (#172, `chunk-05b24ytg.js` `b8t` + `chunk-h7wxhhz9.js` `VSo`/`Ta` + `tengu_rosy_mitten`):
// Preserve scratchpad directory across resumed sessions with 12-decimal-digit short hash.
// ---------------------------------------------------------------------------

export function shortSessionFolderName(sessionId: string): string {
  const digest = createHash('sha256').update(sessionId.toLowerCase()).digest()
  return String(digest.readBigUInt64BE(0) % 10n ** 12n).padStart(12, '0')
}

export type RosyMittenMode = 'off' | 'keep' | 'on'

export function resolveRosyMittenMode(
  rawFlagValue: string | undefined,
  isRemote: boolean = Boolean(process.env.CLAUDE_CODE_REMOTE),
): RosyMittenMode {
  switch (rawFlagValue) {
    case 'all':
      return 'on'
    case 'on':
    case 'on2':
      return isRemote ? 'keep' : 'on'
    case 'keep':
      return 'keep'
    default:
      return 'off'
  }
}

export function resolveResumedScratchpadDir(params: {
  baseTempDir: string
  sanitizedCwd: string
  sessionId: string
  useShortHash?: boolean
  shortScratchpadMode?: RosyMittenMode
  pathExists?: (p: string) => boolean
}): string {
  const exists = params.pathExists ?? existsSync
  const legacyPath = joinPath(
    params.baseTempDir,
    params.sanitizedCwd,
    params.sessionId,
    'scratchpad',
  )
  const mode: RosyMittenMode =
    params.shortScratchpadMode ?? (params.useShortHash ? 'on' : 'off')
  if (mode === 'off') {
    return legacyPath
  }
  // Official 2.1.337 `Ta(e, o)`: existing legacy path takes precedence (`ho(o) !== 'nothing'`).
  if (exists(legacyPath)) {
    return legacyPath
  }
  const shortSessionDir = joinPath(
    params.baseTempDir,
    's',
    shortSessionFolderName(params.sessionId),
  )
  const shortPath = joinPath(shortSessionDir, 'scratchpad')
  // Official `Ta(e, o)`: check the parent `s/<12-digits>` session folder (not just
  // the `scratchpad` leaf subdir) so resumed sessions keep their short folder.
  if (exists(shortSessionDir) || exists(shortPath)) {
    return shortPath
  }
  return mode === 'on' ? shortPath : legacyPath
}

// ---------------------------------------------------------------------------
// Official 2.1.337 (#341, `chunk-zcwbv349.js` `T5t` / `chunk-vhg2t003.js` `qmr`):
// Detect IDE / Desktop read-only helper & config-probe processes so they do
// not register in `/list-agents` / `claude agents` or bind UDS inbox sockets.
// ---------------------------------------------------------------------------

export function isReadOnlyHelperProcess(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const truthy = (v: string | undefined): boolean =>
    v !== undefined && v !== '' && v !== '0' && v.toLowerCase() !== 'false'
  if (truthy(env.CLAUDE_CODE_CONFIG_PROBE)) return true
  const isIdeOrDesktop =
    env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop' ||
    env.CLAUDE_CODE_ENTRYPOINT === 'claude-vscode' ||
    env.CLAUDE_CODE_ENTRYPOINT === 'ide' ||
    truthy(env.CLAUDE_CODE_IDE_HELPER)
  if (
    isIdeOrDesktop &&
    (truthy(env.CLAUDE_CODE_SKIP_PROMPT_HISTORY) ||
      truthy(env.CLAUDE_CODE_STARTER_SAVES_NOTHING))
  ) {
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Official 2.1.336 (#216): dirs declined via "No" at startup `--add-dir` prompt
// ---------------------------------------------------------------------------

let startupLeftOutAddDirs: string[] = []

export function setStartupLeftOutAddDirs(dirs: readonly string[]): void {
  startupLeftOutAddDirs = [...dirs]
}

export function getStartupLeftOutAddDirs(): readonly string[] {
  return startupLeftOutAddDirs
}

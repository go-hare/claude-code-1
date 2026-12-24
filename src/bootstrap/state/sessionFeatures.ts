import type { HookEvent } from 'src/entrypoints/agentSdkTypes.js'
import type { HookCallbackMatcher } from 'src/types/hooks.js'
import {
  getActiveSubconversation,
  getBootstrapSession,
  getBootstrapSessionHost,
  getHostTeleportedSessionIds,
  HostSlot,
  runWithSession,
} from 'src/utils/sessionHost.js'
import type {
  HooksSettings,
  PluginHookMatcher,
} from 'src/utils/settings/types.js'
import { setInitJsonSchema } from './launchOptions.js'

// Union type for registered hooks - can be SDK callbacks or native plugin hooks
type RegisteredHookMatcher = HookCallbackMatcher | PluginHookMatcher

/**
 * Residual leftover-only kairosActive (no official n() sibling bag).
 * Gold 248 redig: SEA hits=0; ge @178521439 / Ie @178534988  - no kairos* slot;
 * export aliases absent; Hbe=_x()&&Jdt()||Zan() (userMsgOptIn only, not kairos OR);
 * is_assistant_mode/--assistant/tengu_kairos_assistant hits=0.
 * (docs/upstream-extraction/v2.1.248/snippets/gold-248-kairosActive-redig.txt).
 * Do NOT collapse onto launchOptions.userMsgOptIn.
 */
export function getKairosActive(): boolean {
  return getBootstrapSession().sessionFlags.kairosActive()
}

export function setKairosActive(value: boolean): void {
  getBootstrapSession().sessionFlags.replaceKairosActive(value)
}

export function setCachedClaudeMdContent(content: string | null): void {
  const sub = getActiveSubconversation()
  if (sub) {
    sub.cachedClaudeMdContent = content
    return
  }
  getBootstrapSession().sessionFlags.replaceCachedClaudeMdContent(content)
}

export function getCachedClaudeMdContent(): string | null {
  const sub = getActiveSubconversation()
  if (sub && 'cachedClaudeMdContent' in sub) {
    return sub.cachedClaudeMdContent ?? null
  }
  return getBootstrapSession().sessionFlags.cachedClaudeMdContent()
}

export type SessionCronTask = {
  id: string
  cron: string
  prompt: string
  createdAt: number
  recurring?: boolean
  /**
   * densable `kind:"loop"`  - ScheduleWakeup dynamic-loop one-shot wakeups.
   * Session-only; never written to disk.
   */
  kind?: 'loop'
  /**
   * Official 2.1.352 (#309): true when Claude called ScheduleWakeup on its own
   * while no `/loop` had been started by the user — fires as a regular
   * scheduled wakeup rather than a `/loop` tick (and does not arm keepalive).
   */
  selfScheduled?: boolean
  scheduledFor?: number
  reason?: string
  keepalive?: boolean
  /**
   * When set, the task was created by an in-process teammate (not the team lead).
   * The scheduler routes fires to that teammate's pendingUserMessages queue
   * instead of the main REPL command queue. Session-only  - never written to disk.
   */
  agentId?: string
}

export type LoopChainState = {
  startedAt: number
  lastScheduledFor: number
  agedOut?: boolean
}

type BootstrapSession = ReturnType<typeof getBootstrapSession>

type PendingLoopCronHostState = {
  pending: boolean
  sessionRef?: WeakRef<BootstrapSession>
}

let loopCronTaskRemovedHook: (() => void) | null = null
const pendingLoopCronRemovalHostSlot = new HostSlot<PendingLoopCronHostState>(
  () => ({ pending: false }),
)
const trackedPendingLoopCronSessions = new Set<WeakRef<BootstrapSession>>()

function trackPendingLoopCronSession(
  session: BootstrapSession,
  slot: PendingLoopCronHostState,
): void {
  const root = session.root
  if (slot.sessionRef?.deref() === root) {
    return
  }
  if (slot.sessionRef) {
    trackedPendingLoopCronSessions.delete(slot.sessionRef)
  }
  const ref = new WeakRef(root)
  slot.sessionRef = ref
  trackedPendingLoopCronSessions.add(ref)
}

function untrackPendingLoopCronSlot(slot: PendingLoopCronHostState): void {
  if (slot.sessionRef) {
    trackedPendingLoopCronSessions.delete(slot.sessionRef)
    slot.sessionRef = undefined
  }
}

function flushPendingLoopCronRemovalForCurrentHost(): void {
  const hook = loopCronTaskRemovedHook
  if (!hook) return
  const state = pendingLoopCronRemovalHostSlot.peek(getBootstrapSessionHost())
  if (state?.pending) {
    state.pending = false
    untrackPendingLoopCronSlot(state)
    try {
      hook()
    } catch {
      // optional in isolated unit tests
    }
  }
}

/**
 * Register a callback invoked when `removeSessionCronTasks` removes a
 * `kind: 'loop'` task without `{ handOff: true }`.
 *
 * Registered by `src/utils/orphanCronResume.ts` at module load so
 * `src/bootstrap/` has zero upward dependency on `src/utils/orphanCronResume.ts`
 * or `src/utils/sessionNameJobSidecar.ts`.
 *
 * Any host that removed a loop task before registration flushes in its own ALS
 * session context upon registration.
 *
 * Returns an unregister callback that clears the registration only if `fn` is
 * still the active hook.
 */
export function registerLoopCronTaskRemovedHook(fn: () => void): () => void {
  loopCronTaskRemovedHook = fn
  flushPendingLoopCronRemovalForCurrentHost()
  for (const ref of [...trackedPendingLoopCronSessions]) {
    trackedPendingLoopCronSessions.delete(ref)
    const session = ref.deref()
    if (!session) continue
    const slot = pendingLoopCronRemovalHostSlot.peek(session.host)
    if (slot?.sessionRef === ref) {
      slot.sessionRef = undefined
    }
    if (!slot?.pending || loopCronTaskRemovedHook !== fn) {
      continue
    }
    runWithSession(session, () => {
      flushPendingLoopCronRemovalForCurrentHost()
    })
  }
  return () => {
    if (loopCronTaskRemovedHook === fn) {
      loopCronTaskRemovedHook = null
    }
  }
}

export function getSessionCronTasks(): SessionCronTask[] {
  flushPendingLoopCronRemovalForCurrentHost()
  return getBootstrapSession().sessionCron.tasks() as SessionCronTask[]
}

export function addSessionCronTask(task: SessionCronTask): void {
  flushPendingLoopCronRemovalForCurrentHost()
  getBootstrapSession().sessionCron.schedule(task)
}

/**
 * Returns the number of tasks actually removed. Callers use this to skip
 * downstream work (e.g. the disk read in removeCronTasks) when all ids
 * were accounted for here.
 */
export function removeSessionCronTasks(
  ids: readonly string[],
  opts?: { handOff?: boolean },
): number {
  if (ids.length === 0) {
    flushPendingLoopCronRemovalForCurrentHost()
    return 0
  }
  const idSet = new Set(ids)
  const cron = getBootstrapSession().sessionCron
  const current = cron.tasks() as SessionCronTask[]
  const remaining = current.filter(t => !idSet.has(t.id))
  const removed = current.length - remaining.length
  if (removed === 0) {
    flushPendingLoopCronRemovalForCurrentHost()
    return 0
  }
  const removedLoop =
    opts?.handOff !== true &&
    current.some(t => t.kind === 'loop' && idSet.has(t.id))
  cron.replaceTasks(remaining)
  if (removedLoop) {
    if (loopCronTaskRemovedHook) {
      const state = pendingLoopCronRemovalHostSlot.peek(
        getBootstrapSessionHost(),
      )
      if (state) {
        state.pending = false
        untrackPendingLoopCronSlot(state)
      }
      try {
        loopCronTaskRemovedHook()
      } catch {
        // optional in isolated unit tests
      }
    } else {
      const session = getBootstrapSession()
      const slot = pendingLoopCronRemovalHostSlot.of(session.host)
      slot.pending = true
      trackPendingLoopCronSession(session, slot)
    }
  } else {
    flushPendingLoopCronRemovalForCurrentHost()
  }
  return removed
}

/** densable `kLi` */
export function getLoopChainStartedAt(
  prompt: string,
): LoopChainState | undefined {
  flushPendingLoopCronRemovalForCurrentHost()
  return getBootstrapSession().sessionCron.chainStartedAt(prompt) as
    | LoopChainState
    | undefined
}

/** densable `$Wn` */
export function setLoopChainStartedAt(
  prompt: string,
  state: LoopChainState,
): void {
  flushPendingLoopCronRemovalForCurrentHost()
  getBootstrapSession().sessionCron.recordChainStart(prompt, state)
}

/** densable `CZt` */
export function clearLoopChainStartedAt(prompt: string): void {
  flushPendingLoopCronRemovalForCurrentHost()
  getBootstrapSession().sessionCron.forgetChainStart(prompt)
}

/** densable `AZt` / `aPt` */
export function getLoopTickInFlightPrompt(): string | null {
  flushPendingLoopCronRemovalForCurrentHost()
  return getBootstrapSession().sessionCron.tickInFlightPrompt() as string | null
}

export function setLoopTickInFlightPrompt(prompt: string | null): void {
  flushPendingLoopCronRemovalForCurrentHost()
  getBootstrapSession().sessionCron.replaceTickInFlightPrompt(prompt)
}

/** densable `FWn` / `RZt` */
export function getLoopConsecutiveKeepalives(): number {
  flushPendingLoopCronRemovalForCurrentHost()
  return getBootstrapSession().sessionCron.consecutiveKeepalives()
}

export function setLoopConsecutiveKeepalives(n: number): void {
  flushPendingLoopCronRemovalForCurrentHost()
  getBootstrapSession().sessionCron.replaceConsecutiveKeepalives(n)
}

/** densable `xLi` / `Dqr` */
export function getLoopEnded(): boolean {
  flushPendingLoopCronRemovalForCurrentHost()
  return getBootstrapSession().sessionCron.ended()
}

export function setLoopEnded(ended: boolean): void {
  flushPendingLoopCronRemovalForCurrentHost()
  getBootstrapSession().sessionCron.replaceEnded(ended)
}

export function setSessionTrustAccepted(accepted: boolean): void {
  getBootstrapSession().sessionFlags.replaceSessionTrustAccepted(accepted)
}

export function getSessionTrustAccepted(): boolean {
  return getBootstrapSession().sessionFlags.sessionTrustAccepted()
}

export function hasExitedPlanModeInSession(): boolean {
  return getBootstrapSession().sessionFlags.hasExitedPlanMode()
}

export function setHasExitedPlanMode(value: boolean): void {
  getBootstrapSession().sessionFlags.replaceHasExitedPlanMode(value)
}

export function needsPlanModeExitAttachment(): boolean {
  return getBootstrapSession().sessionFlags.needsPlanModeExitAttachment()
}

export function setNeedsPlanModeExitAttachment(value: boolean): void {
  getBootstrapSession().sessionFlags.replaceNeedsPlanModeExitAttachment(value)
}

export function handlePlanModeTransition(
  fromMode: string,
  toMode: string,
): void {
  // If switching TO plan mode, clear any pending exit attachment
  // This prevents sending both plan_mode and plan_mode_exit when user toggles quickly
  if (toMode === 'plan' && fromMode !== 'plan') {
    setNeedsPlanModeExitAttachment(false)
  }

  // If switching out of plan mode, trigger the plan_mode_exit attachment
  if (fromMode === 'plan' && toMode !== 'plan') {
    setNeedsPlanModeExitAttachment(true)
  }
}

export function needsAutoModeExitAttachment(): boolean {
  return getBootstrapSession().sessionFlags.needsAutoModeExitAttachment()
}

export function setNeedsAutoModeExitAttachment(value: boolean): void {
  getBootstrapSession().sessionFlags.replaceNeedsAutoModeExitAttachment(value)
}

/** Official vy  - n().sessionFlags.memoryToggledOff() */
export function memoryToggledOff(): boolean {
  return getBootstrapSession().sessionFlags.memoryToggledOff()
}

/** Official by / Yv  - n().sessionFlags.replaceMemoryToggledOff(e) */
export function replaceMemoryToggledOff(value: boolean): void {
  getBootstrapSession().sessionFlags.replaceMemoryToggledOff(value)
}

export function handleAutoModeTransition(
  fromMode: string,
  toMode: string,
): void {
  // Auto↔plan transitions are handled by prepareContextForPlanMode (auto may
  // stay active through plan if opted in) and ExitPlanMode (restores mode).
  // Skip both directions so this function only handles direct auto transitions.
  if (
    (fromMode === 'auto' && toMode === 'plan') ||
    (fromMode === 'plan' && toMode === 'auto')
  ) {
    return
  }
  const fromIsAuto = fromMode === 'auto'
  const toIsAuto = toMode === 'auto'

  // If switching TO auto mode, clear any pending exit attachment
  // This prevents sending both auto_mode and auto_mode_exit when user toggles quickly
  if (toIsAuto && !fromIsAuto) {
    setNeedsAutoModeExitAttachment(false)
  }

  // If switching out of auto mode, trigger the auto_mode_exit attachment
  if (fromIsAuto && !toIsAuto) {
    setNeedsAutoModeExitAttachment(true)
  }
}

// LSP plugin recommendation session tracking
export function hasShownLspRecommendationThisSession(): boolean {
  return getBootstrapSession().sessionFlags.lspRecommendationShownThisSession()
}

export function setLspRecommendationShownThisSession(value: boolean): void {
  getBootstrapSession().sessionFlags.replaceLspRecommendationShownThisSession(
    value,
  )
}

function registeredHookHolder(): {
  registeredHooks: Partial<Record<HookEvent, RegisteredHookMatcher[]>> | null
} {
  return getBootstrapSession().hookRegistry.holder() as {
    registeredHooks: Partial<Record<HookEvent, RegisteredHookMatcher[]>> | null
  }
}

export function registerHookCallbacks(
  hooks: Partial<Record<HookEvent, RegisteredHookMatcher[]>>,
): void {
  const holder = registeredHookHolder()
  if (!holder.registeredHooks) {
    holder.registeredHooks = {}
  }

  // `registerHookCallbacks` may be called multiple times, so we need to merge (not overwrite)
  for (const [event, matchers] of Object.entries(hooks)) {
    const eventKey = event as HookEvent
    if (!holder.registeredHooks[eventKey]) {
      holder.registeredHooks[eventKey] = []
    }
    holder.registeredHooks[eventKey]!.push(...(matchers ?? []))
  }
}

export function getRegisteredHooks(): Partial<
  Record<HookEvent, RegisteredHookMatcher[]>
> | null {
  return registeredHookHolder().registeredHooks
}

export function clearRegisteredPluginHooks(): void {
  const holder = registeredHookHolder()
  if (!holder.registeredHooks) {
    return
  }

  const filtered: Partial<Record<HookEvent, RegisteredHookMatcher[]>> = {}
  for (const [event, matchers] of Object.entries(holder.registeredHooks)) {
    // Keep only callback hooks (those without pluginRoot)
    const callbackHooks = (matchers ?? []).filter(m => !('pluginRoot' in m))
    if (callbackHooks.length > 0) {
      filtered[event as HookEvent] = callbackHooks
    }
  }

  holder.registeredHooks = Object.keys(filtered).length > 0 ? filtered : null
}

export function resetSdkInitState(): void {
  setInitJsonSchema(null)
  registeredHookHolder().registeredHooks = null
}

// Teleported session tracking for reliability logging
export function setTeleportedSessionInfo(info: {
  sessionId: string | null
}): void {
  const next = {
    isTeleported: true,
    hasLoggedFirstMessage: false,
    sessionId: info.sessionId,
  }
  getBootstrapSession().sessionFlags.replaceTeleportedSessionInfo(next)
  // densable zNn: register id for bridge G7 remint suppression
  if (info.sessionId) {
    markTeleportedSessionId(info.sessionId)
  }
}

export function getTeleportedSessionInfo(): {
  isTeleported: boolean
  hasLoggedFirstMessage: boolean
  sessionId: string | null
} | null {
  return getBootstrapSession().sessionFlags.teleportedSessionInfo() as {
    isTeleported: boolean
    hasLoggedFirstMessage: boolean
    sessionId: string | null
  } | null
}

export function markFirstTeleportMessageLogged(): void {
  getBootstrapSession().sessionFlags.markFirstTeleportMessageLogged()
}

/** densable Dm  - strip session_/cse_ prefix for teleportedSessionIds key. */
export function normalizeTeleportedSessionId(id: string): string {
  return id.replace(/^(?:session|cse)_/, '')
}

const TELEPORTED_SESSION_IDS_CAP = 64

/**
 * densable zNn  - mark session as teleported to cloud (FIFO cap 64).
 * Call on teleport start (local id) and success/may-have-committed (remote id).
 */
export function markTeleportedSessionId(sessionId: string): void {
  if (!sessionId) return
  const key = normalizeTeleportedSessionId(sessionId)
  if (!key) return
  const set = getHostTeleportedSessionIds()
  // Re-add to move to insertion end (freshest) when already present
  if (set.has(key)) set.delete(key)
  set.add(key)
  while (set.size > TELEPORTED_SESSION_IDS_CAP) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

/** densable G7  - true if session was teleported to cloud. */
export function isTeleportedSessionId(sessionId: string): boolean {
  if (!sessionId) return false
  return getHostTeleportedSessionIds().has(
    normalizeTeleportedSessionId(sessionId),
  )
}

/** densable Ljp  - clear teleported mark (rare; tests / session recycle). */
export function clearTeleportedSessionId(sessionId: string): void {
  if (!sessionId) return
  getHostTeleportedSessionIds().delete(normalizeTeleportedSessionId(sessionId))
}

// Invoked skills tracking for preservation across compaction
export type InvokedSkillInfo = {
  skillName: string
  skillPath: string
  content: string
  invokedAt: number
  agentId: string | null
}

export function addInvokedSkill(
  skillName: string,
  skillPath: string,
  content: string,
  agentId: string | null = null,
): void {
  const key = `${agentId ?? ''}:${skillName}`
  const info = {
    skillName,
    skillPath,
    content,
    invokedAt: Date.now(),
    agentId,
  }
  getBootstrapSession().invokedSkills.record(key, info)
}

export function getInvokedSkillsForAgent(
  agentId: string | undefined | null,
): Map<string, InvokedSkillInfo> {
  const normalizedId = agentId ?? null
  const filtered = new Map<string, InvokedSkillInfo>()
  for (const [
    key,
    skill,
  ] of getBootstrapSession().invokedSkills.skills() as Map<
    string,
    InvokedSkillInfo
  >) {
    if (skill.agentId === normalizedId) {
      filtered.set(key, skill)
    }
  }
  return filtered
}

export function clearInvokedSkills(
  preservedAgentIds?: ReadonlySet<string>,
): void {
  const bag = getBootstrapSession().invokedSkills
  if (!preservedAgentIds || preservedAgentIds.size === 0) {
    bag.forgetAll()
    return
  }
  for (const [key, skill] of [
    ...(bag.skills() as Map<string, InvokedSkillInfo>),
  ]) {
    if (skill.agentId === null || !preservedAgentIds.has(skill.agentId)) {
      bag.forget(key)
    }
  }
}

export function clearInvokedSkillsForAgent(agentId: string): void {
  const bag = getBootstrapSession().invokedSkills
  for (const [key, skill] of [
    ...(bag.skills() as Map<string, InvokedSkillInfo>),
  ]) {
    if (skill.agentId === agentId) {
      bag.forget(key)
    }
  }
}

export function getMainThreadAgentType(): string | undefined {
  const sub = getActiveSubconversation()
  if (sub && 'mainThreadAgentType' in sub) {
    return sub.mainThreadAgentType
  }
  return getBootstrapSession().hookRegistry.mainThreadAgentType() as
    | string
    | undefined
}

export function setMainThreadAgentType(agentType: string | undefined): void {
  const sub = getActiveSubconversation()
  if (sub) {
    sub.mainThreadAgentType = agentType
    return
  }
  getBootstrapSession().hookRegistry.replaceMainThreadAgentType(agentType)
}

/** densable fne  - main-thread agent frontmatter hooks (after QEt trust gate). */
export function getMainThreadAgentHooks(): HooksSettings | undefined {
  const sub = getActiveSubconversation()
  if (sub && 'mainThreadAgentHooks' in sub) {
    return sub.mainThreadAgentHooks as HooksSettings | undefined
  }
  return getBootstrapSession().hookRegistry.mainThreadAgentHooks() as
    | HooksSettings
    | undefined
}

/** densable b1r */
export function setMainThreadAgentHooks(
  hooks: HooksSettings | undefined,
): void {
  const sub = getActiveSubconversation()
  if (sub) {
    sub.mainThreadAgentHooks = hooks
    return
  }
  getBootstrapSession().hookRegistry.replaceMainThreadAgentHooks(hooks)
}

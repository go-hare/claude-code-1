import { getSessionId, getMainThreadAgentType } from '../bootstrap/state.js'
import { clearRegisteredCommandsCache } from './commandRegistry.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import type { HookResultMessage, Message } from '../types/message.js'
import { createAttachmentMessage, resetSentSkillNames } from './attachments.js'
import { logContextWindowEnforcementStartupNotices } from './context.js'
import { logForDebugging } from './debug.js'
import { withDiagnosticsTiming } from './diagLogs.js'
import { isBareMode } from './envUtils.js'
import { updateWatchPaths } from './hooks/fileChangedWatcher.js'
import { shouldAllowManagedHooksOnly } from './hooks/hooksConfigSnapshot.js'
import {
  executeSessionStartHooks,
  executeSetupHooks,
  type PluginHookMatcherIdentity,
  type SessionStartHookExecutionOptions,
} from './hooks.js'
import { logError } from './log.js'
import { loadPluginHooks } from './plugins/loadPluginHooks.js'
import { getBootstrapSession, RootSessionSlot } from './sessionHost.js'
import { cacheSessionTitle, getCurrentSessionTitle } from './sessionStorage.js'
import { sanitizeSessionTitle } from './sessionTitleSanitize.js'

export type SessionStartCoverageState = {
  pluginsCovered: Map<string, string>
  pluginsSucceeded: Set<string>
  hooksDispatched: number
  hasDispatched: boolean
}

export function createSessionStartCoverageState(): SessionStartCoverageState {
  return {
    pluginsCovered: new Map(),
    pluginsSucceeded: new Set(),
    hooksDispatched: 0,
    hasDispatched: false,
  }
}

type SessionStartSessionState = {
  coverageState: SessionStartCoverageState
  // Set by processSessionStartHooks when a hook emits initialUserMessage;
  // consumed once by takeInitialUserMessage. This side channel avoids changing
  // the Promise<HookResultMessage[]> return type that main.tsx and print.ts
  // both already await on (sessionStartHooksPromise is kicked in main.tsx and
  // joined later — rippling a structural return-type change through that
  // handoff would touch five callsites for what is a print-mode-only value).
  pendingInitialUserMessage: string | undefined
  // Official 2.1.x: SessionStart sessionTitle is cached here for startup/resume
  // and applied after the session is ready (takeSessionStartTitle).
  pendingSessionTitle: string | undefined
}

const sessionStartSessionSlot = new RootSessionSlot<SessionStartSessionState>(
  () => ({
    coverageState: createSessionStartCoverageState(),
    pendingInitialUserMessage: undefined,
    pendingSessionTitle: undefined,
  }),
)

function getSessionStartState(): SessionStartSessionState {
  return sessionStartSessionSlot.of(getBootstrapSession())
}

function foldPluginKey(value: string): string {
  return value.trim().toLowerCase()
}

function isInlinePluginId(pluginId: string): boolean {
  return !pluginId.includes('@') || pluginId.endsWith('@inline')
}

/**
 * Gold `Wft` (#505) — compute which late-loaded plugins still owe a
 * SessionStart run. Tracks covered plugins by folded `pluginId` (not just
 * `pluginName`), and only allows a same-name stand-in when the prior entry is
 * no longer active, has not succeeded, has not already stood in, and at least
 * one side is an inline/unqualified plugin id.
 */
export function computeOwedSessionStartPlugins(
  state: Pick<SessionStartCoverageState, 'pluginsCovered' | 'pluginsSucceeded'>,
  matchers: readonly PluginHookMatcherIdentity[],
  activePluginIds: ReadonlySet<string> = new Set(),
): {
  owed: PluginHookMatcherIdentity[]
  stoodFor: Map<string, string>
} {
  const covered = Array.from(state.pluginsCovered, ([id, name]) => ({
    id,
    name: foldPluginKey(name),
    folded: foldPluginKey(id),
  }))
  const coveredIds = new Set(covered.map(entry => entry.folded))
  const succeededIds = new Set(
    Array.from(state.pluginsSucceeded, foldPluginKey),
  )
  const activeFolded = new Set(Array.from(activePluginIds, foldPluginKey))
  const owed: PluginHookMatcherIdentity[] = []
  const stoodFor = new Map<string, string>()
  const used = new Set<string>()

  for (const matcher of matchers) {
    const { pluginId } = matcher
    const foldedId = foldPluginKey(pluginId)
    if (coveredIds.has(foldedId) || stoodFor.has(foldedId)) {
      continue
    }
    const foldedName = foldPluginKey(matcher.pluginName)
    const standIn = covered.find(
      entry =>
        entry.name === foldedName &&
        !activeFolded.has(entry.folded) &&
        !succeededIds.has(entry.folded) &&
        !used.has(entry.folded) &&
        (isInlinePluginId(entry.id) || isInlinePluginId(pluginId)),
    )
    if (standIn === undefined) {
      owed.push(matcher)
      continue
    }
    stoodFor.set(foldedId, standIn.id)
    used.add(standIn.folded)
  }

  return { owed, stoodFor }
}

export function resetSessionStartCoverageForTesting(): void {
  const { coverageState } = getSessionStartState()
  coverageState.pluginsCovered.clear()
  coverageState.pluginsSucceeded.clear()
  coverageState.hooksDispatched = 0
  coverageState.hasDispatched = false
}

type SessionStartHooksOptions = {
  sessionId?: string
  agentType?: string
  model?: string
  forceSyncExecution?: boolean
  messages?: Message[]
  signal?: AbortSignal
  orphaned?: AbortSignal
  newPluginsOnly?: SessionStartHookExecutionOptions['newPluginsOnly']
  storageV5?: unknown
}

export function takeInitialUserMessage(): string | undefined {
  const state = getSessionStartState()
  const v = state.pendingInitialUserMessage
  state.pendingInitialUserMessage = undefined
  return v
}

export function takeSessionStartTitle(): string | undefined {
  const state = getSessionStartState()
  const v = state.pendingSessionTitle
  state.pendingSessionTitle = undefined
  return v
}

/** Test-only helper to seed pending SessionStart side-channel values for the active root session. */
export function _seedPendingSessionStartForTests(seed: {
  initialUserMessage?: string
  sessionTitle?: string
}): void {
  const state = getSessionStartState()
  if (Object.hasOwn(seed, 'initialUserMessage')) {
    state.pendingInitialUserMessage = seed.initialUserMessage
  }
  if (Object.hasOwn(seed, 'sessionTitle')) {
    state.pendingSessionTitle = seed.sessionTitle
  }
}

/**
 * Apply a SessionStart/UserPromptSubmit sessionTitle to the current session.
 * densable 2.1.221: hook titles go through uge (same FXe funnel as /rename).
 * No-ops when empty, unchanged, or title already matches.
 */
export function applyHookSessionTitle(title: string | undefined): void {
  if (!title) return
  // densable U3t/FXe: sanitize before cache (Cc/Cf → space, C0/C1 strip, OMb=200)
  const sanitized = sanitizeSessionTitle(title)
  if (!sanitized) return
  const sessionId = getSessionId()
  const existing = getCurrentSessionTitle(sessionId)
  if (existing === sanitized) return
  // densable also re-vhn(existing) for equality; uge is a strict superset for
  // already-clean titles, so direct compare is enough once both paths sanitize.
  logForDebugging(`Hook sessionTitle applied (${[...sanitized].length} chars)`)
  cacheSessionTitle(sanitized)
}

function reloadSkillsFromSessionStartHook(): void {
  // Official: YN() + Zee() + sV.emit() equivalent — clear skill/command caches
  // so skills installed by SessionStart hooks are visible this session.
  clearRegisteredCommandsCache()
  resetSentSkillNames()
  logEvent('hook_session_start_reload_skills', {
    source:
      'session_start' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  logForDebugging('SessionStart hook requested reloadSkills — caches cleared')
}

// Note to CLAUDE: do not add ANY "warmup" logic. It is **CRITICAL** that you do not add extra work on startup.
export async function processSessionStartHooks(
  // densable 2.1.214 #47: SessionStart source includes "fork" (branch / --fork-session)
  source: 'startup' | 'resume' | 'clear' | 'compact' | 'fork',
  {
    sessionId,
    agentType,
    model,
    forceSyncExecution,
    messages,
    signal,
    orphaned,
    newPluginsOnly,
    storageV5,
  }: SessionStartHooksOptions = {},
): Promise<HookResultMessage[]> {
  if (orphaned?.aborted) {
    return []
  }
  // densable ipr / Official 2.1.337 (#385 `chunk-872997pb.js@2216793`):
  // `if (o !== "compact" && !Se) Xqr()` — compact is not a session (re)start,
  // and mid-session live plugin adoption (`newPluginsOnly`) must NOT arm the
  // session-start latch and stall concurrent prompt submissions.
  let sessionStart: { complete: () => void } | undefined
  if (source !== 'compact' && !newPluginsOnly) {
    try {
      /* eslint-disable @typescript-eslint/no-require-imports */
      const { beginSessionStartLatch } =
        require('./processUserInput/promptSubmitEntries.js') as typeof import('./processUserInput/promptSubmitEntries.js')
      /* eslint-enable @typescript-eslint/no-require-imports */
      sessionStart = beginSessionStartLatch()
    } catch {
      // isolation — optional
    }
  }
  // --bare skips all hooks. executeHooks already early-returns under --bare
  // (hooks.ts:1861), but this skips the loadPluginHooks() await below too —
  // no point loading plugin hooks that'll never run.
  if (isBareMode()) {
    sessionStart?.complete()
    return []
  }
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { leftoverIhrUxe, LEFTOVER_IHR_SESSION_START } =
      require('./collapseReadSearch.js') as typeof import('./collapseReadSearch.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    leftoverIhrUxe.setSpinnerColors(
      'claudeBlue_FOR_SYSTEM_SPINNER',
      'claudeBlueShimmer_FOR_SYSTEM_SPINNER',
    )
    leftoverIhrUxe.setSpinnerMessage(LEFTOVER_IHR_SESSION_START)
  } catch {
    // isolation — optional
  }
  try {
    // densable 2.1.223 #16/#17 — startup notices for DISABLE_1M / unknown model window
    if (model) {
      logContextWindowEnforcementStartupNotices(model)
    }
    const hookMessages: HookResultMessage[] = []
    const additionalContexts: string[] = []
    const allWatchPaths: string[] = []
    let shouldReloadSkills = false
    let sessionTitleFromHooks: string | undefined

    // Skip loading plugin hooks if restricted to managed hooks only
    // Plugin hooks are untrusted external code that should be blocked by policy
    if (shouldAllowManagedHooksOnly()) {
      logForDebugging(
        'Skipping plugin hooks - allowManagedHooksOnly is enabled',
      )
    } else {
      // Ensure plugin hooks are loaded before executing SessionStart hooks.
      // loadPluginHooks() may be called early during startup (fire-and-forget, non-blocking)
      // to pre-load hooks, but we must guarantee hooks are registered before executing them.
      // This function is memoized, so if hooks are already loaded, this returns immediately
      // with negligible overhead (just a cache lookup).
      try {
        await withDiagnosticsTiming('load_plugin_hooks', () =>
          loadPluginHooks(),
        )
      } catch (error) {
        // Log error but don't crash - continue with session start without plugin hooks
        /* eslint-disable no-restricted-syntax -- both branches wrap with context, not a toError case */
        const enhancedError =
          error instanceof Error
            ? new Error(
                `Failed to load plugin hooks during ${source}: ${error.message}`,
              )
            : new Error(
                `Failed to load plugin hooks during ${source}: ${String(error)}`,
              )
        /* eslint-enable no-restricted-syntax */

        if (error instanceof Error && error.stack) {
          enhancedError.stack = error.stack
        }

        logError(enhancedError)

        // Provide specific guidance based on error type
        const errorMessage =
          error instanceof Error ? error.message : String(error)
        let userGuidance = ''

        if (
          errorMessage.includes('Failed to clone') ||
          errorMessage.includes('network') ||
          errorMessage.includes('ETIMEDOUT') ||
          errorMessage.includes('ENOTFOUND')
        ) {
          userGuidance =
            'This appears to be a network issue. Check your internet connection and try again.'
        } else if (
          errorMessage.includes('Permission denied') ||
          errorMessage.includes('EACCES') ||
          errorMessage.includes('EPERM')
        ) {
          userGuidance =
            'This appears to be a permissions issue. Check file permissions on ~/.claude/plugins/'
        } else if (
          errorMessage.includes('Invalid') ||
          errorMessage.includes('parse') ||
          errorMessage.includes('JSON') ||
          errorMessage.includes('schema')
        ) {
          userGuidance =
            'This appears to be a configuration issue. Check your plugin settings in .claude/settings.json'
        } else {
          userGuidance =
            'Please fix the plugin configuration or remove problematic plugins from your settings.'
        }

        logForDebugging(
          `Warning: Failed to load plugin hooks. SessionStart hooks from plugins will not execute. ` +
            `Error: ${errorMessage}. ${userGuidance}`,
          { level: 'warn' },
        )

        // Continue execution - plugin hooks won't be available, but project-level hooks
        // from .claude/settings.json (loaded via captureHooksConfigSnapshot) will still work
      }
    }

    if (orphaned?.aborted) {
      return []
    }

    // Execute SessionStart hooks, ignoring blocking errors
    // Use the provided agentType or fall back to the one stored in bootstrap state
    const resolvedAgentType = agentType ?? getMainThreadAgentType()
    const sessionStartState = getSessionStartState()
    const sessionCoverageState = sessionStartState.coverageState
    sessionCoverageState.hasDispatched = true
    for await (const hookResult of executeSessionStartHooks(
      source,
      sessionId,
      resolvedAgentType,
      model,
      signal,
      undefined,
      forceSyncExecution,
      messages,
      {
        newPluginsOnly,
        orphaned,
        storageV5,
        onMatched: (matchedPlugins, count) => {
          sessionCoverageState.hooksDispatched += count
          if (source === 'compact') return
          const stoodFor = newPluginsOnly
            ? []
            : computeOwedSessionStartPlugins(
                sessionCoverageState,
                matchedPlugins,
              ).stoodFor.values()
          for (const id of stoodFor) {
            sessionCoverageState.pluginsSucceeded.add(id)
          }
          for (const p of matchedPlugins) {
            sessionCoverageState.pluginsCovered.set(
              p.pluginId,
              foldPluginKey(p.pluginName),
            )
          }
        },
      },
    )) {
      if (signal?.aborted || orphaned?.aborted) {
        return []
      }
      if (hookResult.message) {
        hookMessages.push(hookResult.message)
      }
      if (
        hookResult.additionalContexts &&
        hookResult.additionalContexts.length > 0
      ) {
        additionalContexts.push(...hookResult.additionalContexts)
      }
      if (hookResult.initialUserMessage) {
        sessionStartState.pendingInitialUserMessage =
          hookResult.initialUserMessage
      }
      if (hookResult.sessionTitle) {
        sessionTitleFromHooks = hookResult.sessionTitle
      }
      if (hookResult.reloadSkills) {
        shouldReloadSkills = true
      }
      if (hookResult.watchPaths && hookResult.watchPaths.length > 0) {
        allWatchPaths.push(...hookResult.watchPaths)
      }
    }

    if (signal?.aborted || orphaned?.aborted) {
      return []
    }

    // Official 2.1.x: reload skills before applying title so skills installed
    // by this SessionStart run are available in the same session.
    if (shouldReloadSkills) {
      reloadSkillsFromSessionStartHook()
    }

    // densable: Wos = e==="startup"||e==="resume"||e==="fork" ? c : void 0
    // (title cache for startup/resume/fork; not clear/compact).
    if (
      (source === 'startup' || source === 'resume' || source === 'fork') &&
      sessionTitleFromHooks
    ) {
      sessionStartState.pendingSessionTitle = sessionTitleFromHooks
      // Also apply immediately so interactive UI can show it without waiting
      // for takeSessionStartTitle consumers.
      applyHookSessionTitle(sessionTitleFromHooks)
    }

    if (allWatchPaths.length > 0) {
      updateWatchPaths(allWatchPaths)
    }

    // If hooks provided additional context, add it as a message
    if (additionalContexts.length > 0) {
      const contextMessage = createAttachmentMessage({
        type: 'hook_additional_context',
        content: additionalContexts,
        hookName: 'SessionStart',
        toolUseID: 'SessionStart',
        hookEvent: 'SessionStart',
      })
      hookMessages.push(contextMessage)
    }

    return hookMessages
  } finally {
    try {
      /* eslint-disable @typescript-eslint/no-require-imports */
      const { leftoverIhrUxe } =
        require('./collapseReadSearch.js') as typeof import('./collapseReadSearch.js')
      /* eslint-enable @typescript-eslint/no-require-imports */
      leftoverIhrUxe.setSpinnerMessage(null)
      leftoverIhrUxe.setSpinnerColors(null, null)
    } catch {
      // isolation — optional
    }
    sessionStart?.complete()
  }
}

export async function processSetupHooks(
  trigger: 'init' | 'maintenance',
  { forceSyncExecution }: { forceSyncExecution?: boolean } = {},
): Promise<HookResultMessage[]> {
  // Same rationale as processSessionStartHooks above.
  if (isBareMode()) {
    return []
  }
  const hookMessages: HookResultMessage[] = []
  const additionalContexts: string[] = []

  if (shouldAllowManagedHooksOnly()) {
    logForDebugging('Skipping plugin hooks - allowManagedHooksOnly is enabled')
  } else {
    try {
      await loadPluginHooks()
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error)
      logForDebugging(
        `Warning: Failed to load plugin hooks. Setup hooks from plugins will not execute. Error: ${errorMessage}`,
        { level: 'warn' },
      )
    }
  }

  for await (const hookResult of executeSetupHooks(
    trigger,
    undefined,
    undefined,
    forceSyncExecution,
  )) {
    if (hookResult.message) {
      hookMessages.push(hookResult.message)
    }
    if (
      hookResult.additionalContexts &&
      hookResult.additionalContexts.length > 0
    ) {
      additionalContexts.push(...hookResult.additionalContexts)
    }
  }

  if (additionalContexts.length > 0) {
    const contextMessage = createAttachmentMessage({
      type: 'hook_additional_context',
      content: additionalContexts,
      hookName: 'Setup',
      toolUseID: 'Setup',
      hookEvent: 'Setup',
    })
    hookMessages.push(contextMessage)
  }

  return hookMessages
}

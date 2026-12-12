import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { EMPTY_USAGE, type NonNullableUsage } from '@ant/model-provider'
import {
  clearRefusalFallbackModelLatch,
  getFlagSettingsInline,
  getMainLoopModelOverride,
  getRefusalFallbackModelLatch,
  getSessionId,
  setFlagSettingsInline,
  setMainLoopModelOverride,
} from 'src/bootstrap/state.js'
import type {
  SDKMessage,
  SDKPermissionDenial,
} from 'src/entrypoints/agentSdkTypes.js'
import type { HostEngine, HostTurnReturn } from './engine/hostEngine.js'
import {
  createQueryEngineHostControlPlane,
  type QueryEngineHostControlPlane,
  type QueryEngineHostTurnRuntime,
} from './engine/queryEngineHostAdapter.js'
import { emitLocalCommandResult } from './queryEngine/localCommandOutput.js'
import {
  bindGeneratorToSessionContext,
  captureInitialBoundContext,
  resolveTurnAlsScope,
  runInCapturedSessionContext,
} from './queryEngine/sessionContextBinding.js'
// Evaluate sdkHelpers before turnPreparation (which pulls commands -> tools ->
// BashTool.tsx) so DEFAULT_BG_TIMEOUT_MAX_MS and NON_INTERACTIVE_BG_TIMEOUT_CAP_MS
// are initialized before BashTool reads them back through QueryEngine.
export {
  DEFAULT_BG_TIMEOUT_MAX_MS,
  formatNonInteractiveBgTimeoutGuidance,
  formatNonInteractiveBgTimeoutToolDescription,
  NON_INTERACTIVE_BG_TIMEOUT_CAP_MS,
  normalizeInformationalContent,
  resolveNonInteractiveBgTimeoutMs,
  shouldRetainProgressInMutableMessages,
} from './queryEngine/sdkHelpers.js'
import { prepareQueryTurn } from './queryEngine/turnPreparation.js'
import { runQueryTurnStreamLoop } from './queryEngine/turnStreamLoop.js'
import type {
  CapturedCwdScope,
  QueryEngineConfig,
  QueryEngineTurnState,
  SubmitMessageOptions,
} from './queryEngine/types.js'
import type { Message } from './types/message.js'
import {
  createAbortController,
  createAbortErrorReason,
} from './utils/abortController.js'
import {
  clientInterruptLabel,
  createInterruptAbortReason,
  type InterruptHookSource,
  remoteCancelAbortReason,
  remoteRewindAbortReason,
  systemPermissionDeniedAbortReason,
  userPermissionDeniedAbortReason,
} from './utils/hooks/interruptReason.js'
import {
  DEFAULT_SESSION_EFFORT,
  levelSessionEffort,
  resolveHostEffortFlagPatch,
  sessionEffortEquals,
  teSettingsEffortTable,
  unpinAllEffortLaunchPins,
} from './utils/effort.js'
import type { FileStateCache } from './utils/fileStateCache.js'
import {
  getMainLoopModel,
  parseUserSpecifiedModel,
} from './utils/model/model.js'
import type { Session, SubconversationAlsContext } from './utils/sessionRoot.js'
import { settingsChangeDetector } from './utils/settings/changeDetector.js'
import { SettingsSchema } from './utils/settings/types.js'
import { createTaskRegistry, type TaskRegistry } from './utils/taskRegistry.js'
import { ToolStateSlots } from './utils/toolState.js'

export {
  buildStreamEventOut,
  createPartialStreamRetractionCloser,
} from './queryEngine/partialStreamRetraction.js'
export {
  extractDecisionReasonCode,
  isAutoModeNoVerdictDenialResult,
} from './queryEngine/permissionTracking.js'
export { resolveQueryEngineResultVerdict } from './queryEngine/resultVerdict.js'
export type { QueryEngineConfig } from './queryEngine/types.js'
export {
  checkCallDirectoryHold,
  MissingWorkingDirectoryError,
  missingWorkingDirectoryPins,
  recordPermissionCheckedCwd,
  setCwdOrPinMissing,
  verifyApprovedShellDirectory,
} from './queryEngine/workingDirectoryHold.js'

/**
 * QueryEngine owns the query lifecycle and session state for a conversation.
 * It extracts the core logic from ask() into a standalone class that can be
 * used by both the headless/SDK path and (in a future phase) the REPL.
 *
 * One QueryEngine per conversation. Each submitMessage() call starts a new
 * turn within the same conversation. State (messages, file cache, usage, etc.)
 * persists across turns.
 */
export class QueryEngine {
  private config: QueryEngineConfig
  private readonly boundSession: Session | undefined
  private readonly boundSubconversation: SubconversationAlsContext | undefined
  private readonly boundCwd: CapturedCwdScope | undefined
  private mutableMessages: Message[]
  private abortController: AbortController
  private lastInterruptedAbortController: AbortController | null = null
  private permissionDenials: SDKPermissionDenial[]
  private totalUsage: NonNullableUsage
  private hasHandledOrphanedPermission = false
  private hasHandledDeferredToolUse = false
  private setModelSupersededFlagModel = false
  private readFileState: FileStateCache
  // Turn-scoped skill discovery tracking (feeds was_discovered on
  // tengu_skill_tool_invocation). Must persist across the two
  // processUserInputContext rebuilds inside submitMessage, but is cleared
  // at the start of each submitMessage to avoid unbounded growth across
  // many turns in SDK mode.
  private discoveredSkillNames = new Set<string>()
  private loadedNestedMemoryPaths = new Set<string>()
  private pendingNestedMemoryTriggers = new Set<string>()
  private sessionToolState: ToolStateSlots
  /** densable `Xm(e,o)` — caller's session registry, or engine-local fallback. */
  private taskRegistry: TaskRegistry
  private readonly turnState: QueryEngineTurnState
  private readonly hostControlPlane: QueryEngineHostControlPlane<
    SubmitMessageOptions,
    SDKMessage
  >
  /**
   * Unified `HostEngine` control plane managing closed-gate (`Ye`), serialized
   * turn queue (`Ke`/`Me`/`Ne`), interrupt (`still_queued` + lifecycle), and
   * sticky control intents (`setModel`, `setPermissionMode`,
   * `setMaxThinkingTokens`, `applyFlagSettings`, `seedReadState`).
   */
  readonly hostEngine: HostEngine

  constructor(config: QueryEngineConfig) {
    this.config = config
    const bound = captureInitialBoundContext(config.session)
    this.boundSession = bound.boundSession
    this.boundSubconversation = bound.boundSubconversation
    this.boundCwd = bound.boundCwd
    this.sessionToolState = config.toolState ?? new ToolStateSlots()
    this.taskRegistry =
      config.taskRegistry ??
      this.runInBoundSession(() =>
        createTaskRegistry(config.getAppState, config.setAppState),
      )
    this.mutableMessages = config.initialMessages ?? []
    this.abortController = this.runInBoundSession(
      () => config.abortController ?? createAbortController(),
    )
    this.permissionDenials = []
    this.readFileState = config.readFileCache
    this.totalUsage = EMPTY_USAGE
    const engine = this
    this.turnState = {
      sessionKey: this,
      get config() {
        return engine.config
      },
      mutableMessages: this.mutableMessages,
      get abortController() {
        return engine.abortController
      },
      get permissionDenials() {
        return engine.permissionDenials
      },
      set permissionDenials(value) {
        engine.permissionDenials = value
      },
      get totalUsage() {
        return engine.totalUsage
      },
      set totalUsage(value) {
        engine.totalUsage = value
      },
      get hasHandledOrphanedPermission() {
        return engine.hasHandledOrphanedPermission
      },
      set hasHandledOrphanedPermission(value) {
        engine.hasHandledOrphanedPermission = value
      },
      get hasHandledDeferredToolUse() {
        return engine.hasHandledDeferredToolUse
      },
      set hasHandledDeferredToolUse(value) {
        engine.hasHandledDeferredToolUse = value
      },
      readFileState: this.readFileState,
      discoveredSkillNames: this.discoveredSkillNames,
      loadedNestedMemoryPaths: this.loadedNestedMemoryPaths,
      pendingNestedMemoryTriggers: this.pendingNestedMemoryTriggers,
      sessionToolState: this.sessionToolState,
      taskRegistry: this.taskRegistry,
      setModel: model => this.setModel(model),
    }
    this.hostControlPlane = createQueryEngineHostControlPlane<
      SubmitMessageOptions,
      SDKMessage
    >({
      getSessionId: () => getSessionId(),
      getReadFileState: () => this.readFileState,
      resolveExternalAbortController: () => {
        // If our internally-owned abortController was aborted strictly to
        // interrupt a previous in-flight turn, issue a fresh one so subsequent
        // queued turns run un-aborted (HostEngine interrupt parity).
        if (
          this.lastInterruptedAbortController !== null &&
          this.abortController === this.lastInterruptedAbortController &&
          this.abortController !== this.config.abortController
        ) {
          this.abortController = createAbortController()
          this.lastInterruptedAbortController = null
        }
        return this.abortController
      },
      defaultAlsScope: {
        runInScope: fn => this.runInBoundSession(fn),
        bindGenerator: createGen =>
          bindGeneratorToSessionContext(
            createGen,
            this.boundSession,
            this.boundSubconversation,
            this.boundCwd,
          ),
      },
      hostOwnsPermissionMode: config.hostOwnsPermissionMode,
      onCommandLifecycle: config.onCommandLifecycle,
      mirrorCommandLifecycleToSdk: config.mirrorCommandLifecycleToSdk,
      onControlIntent: intent => {
        if (intent.type === 'set_model') {
          const latch = getRefusalFallbackModelLatch()
          if (
            latch &&
            getMainLoopModelOverride()?.toLowerCase() ===
              latch.fallbackModel.toLowerCase()
          ) {
            setMainLoopModelOverride(latch.previousOverride)
          }
          clearRefusalFallbackModelLatch('model_pick')
          const normalizedModel =
            typeof intent.model === 'string' && intent.model.trim().length > 0
              ? intent.model.trim()
              : undefined
          const isExplicitDefault = normalizedModel?.toLowerCase() === 'default'
          // Sync bootstrap mainLoopModelOverride & AppState.mainLoopModelForSession:
          // non-null models propagate to both; reset (`null`/`undefined`/whitespace)
          // or `'default'` clears the override instead of wiping non-null picks.
          if (normalizedModel === undefined || isExplicitDefault) {
            setMainLoopModelOverride(undefined)
          } else {
            setMainLoopModelOverride(normalizedModel)
          }
          // Strip stale inline flag-settings `model` key so explicit `set_model`
          // (including reset via `null`) never falls back to a prior flag model.
          const existingFlagSettings = getFlagSettingsInline()
          if (
            existingFlagSettings &&
            Object.hasOwn(existingFlagSettings, 'model')
          ) {
            const { model: _droppedFlagModel, ...restFlagSettings } =
              existingFlagSettings
            setFlagSettingsInline(restFlagSettings)
            settingsChangeDetector.notifyChange('flagSettings')
          }
          this.config.userSpecifiedModel = normalizedModel
          this.setModelSupersededFlagModel = true
          const nextSessionModel =
            normalizedModel === undefined || isExplicitDefault
              ? null
              : normalizedModel
          this.config.setAppState(prev =>
            prev.mainLoopModelForSession === nextSessionModel
              ? prev
              : { ...prev, mainLoopModelForSession: nextSessionModel },
          )
        } else if (intent.type === 'set_max_thinking_tokens') {
          if (
            intent.max_thinking_tokens === null ||
            intent.max_thinking_tokens === undefined
          ) {
            this.config.thinkingConfig = undefined
          }
        } else if (intent.type === 'apply_flag_settings') {
          const valid = this.applyFlagSettingsOverlay(intent.settings, true)
          if (valid && Object.hasOwn(intent.settings, 'model')) {
            this.config.userSpecifiedModel = undefined
            this.setModelSupersededFlagModel = false
          }
        }
      },
      log: config.hostEngineLog,
      executeTurn: (prompt, options, runtime) =>
        this.submitMessageInner(prompt, options, runtime),
    })
    this.hostEngine = this.hostControlPlane.hostEngine
    this.runInBoundSession(() => {
      try {
        /* eslint-disable @typescript-eslint/no-require-imports */
        const { leftoverIhrStartXe } =
          require('./utils/collapseReadSearch.js') as typeof import('./utils/collapseReadSearch.js')
        /* eslint-enable @typescript-eslint/no-require-imports */
        leftoverIhrStartXe()
      } catch {
        // isolation — optional
      }
    })
  }

  private runInBoundSession<T>(fn: () => T): T {
    return runInCapturedSessionContext(
      this.boundSession,
      this.boundSubconversation,
      this.boundCwd,
      fn,
    )
  }

  getBoundSession(): Session | undefined {
    return this.boundSession
  }

  submitMessage(
    prompt: string | ContentBlockParam[],
    options?: SubmitMessageOptions,
  ): AsyncGenerator<SDKMessage, void, unknown> {
    const { session, subconversation, cwdScope, alsScope } =
      resolveTurnAlsScope({
        boundSession: this.boundSession,
        boundSubconversation: this.boundSubconversation,
        boundCwd: this.boundCwd,
      })
    // If an internally-owned abortController was previously aborted while idle
    // (or for a completed turn) and no turn is currently active, mint a fresh
    // controller before returning so `getAbortSignal()` immediately reflects
    // the live signal for this new turn rather than a stale aborted one.
    this.runInBoundSession(() => {
      if (
        !this.hostEngine.isClosed() &&
        this.lastInterruptedAbortController !== null &&
        this.abortController === this.lastInterruptedAbortController &&
        this.abortController !== this.config.abortController &&
        !this.hostControlPlane.hasActiveTurn()
      ) {
        this.abortController = createAbortController()
        this.lastInterruptedAbortController = null
      }
    })
    return bindGeneratorToSessionContext(
      () =>
        this.hostControlPlane.submitTurn({
          prompt,
          options,
          alsScope,
        }),
      session,
      subconversation,
      cwdScope,
    )
  }

  private applyFlagSettingsOverlay(
    settings: Record<string, unknown>,
    isDirectIntent = false,
  ): boolean {
    if (
      typeof settings !== 'object' ||
      settings === null ||
      Array.isArray(settings)
    ) {
      return false
    }
    const existing = getFlagSettingsInline() ?? {}
    const merged: Record<string, unknown> = {
      ...existing,
      ...settings,
    }
    for (const key of Object.keys(merged)) {
      if (merged[key] === null) {
        delete merged[key]
      }
    }
    const parsed = SettingsSchema().safeParse(merged)
    if (!parsed.success) {
      return false
    }
    const existingKeys = Object.keys(existing)
    const mergedKeys = Object.keys(merged)
    const unchanged =
      existingKeys.length === mergedKeys.length &&
      mergedKeys.every(
        key =>
          Object.hasOwn(existing, key) && Object.is(existing[key], merged[key]),
      )
    const hasModelKey = Object.hasOwn(settings, 'model')
    const desiredModelOverride =
      hasModelKey && settings.model != null ? String(settings.model) : undefined
    const modelOverrideChanged =
      hasModelKey && getMainLoopModelOverride() !== desiredModelOverride
    const hasEffortLevel =
      isDirectIntent && Object.hasOwn(settings, 'effortLevel')
    const hasUltracode = isDirectIntent && Object.hasOwn(settings, 'ultracode')
    const hasEffortPatch = hasEffortLevel || hasUltracode
    if (unchanged && !modelOverrideChanged && !hasEffortPatch) {
      return true
    }
    if (!unchanged) {
      setFlagSettingsInline(merged)
    }
    if (hasModelKey) {
      clearRefusalFallbackModelLatch('model_pick')
      setMainLoopModelOverride(desiredModelOverride)
      const nextSessionModel = desiredModelOverride ?? null
      this.config.setAppState(prev =>
        prev.mainLoopModelForSession === nextSessionModel
          ? prev
          : { ...prev, mainLoopModelForSession: nextSessionModel },
      )
    }
    if (!unchanged || modelOverrideChanged) {
      settingsChangeDetector.notifyChange('flagSettings')
    }
    if (hasEffortPatch) {
      const userModel =
        !hasModelKey && this.config.userSpecifiedModel
          ? parseUserSpecifiedModel(this.config.userSpecifiedModel)
          : undefined
      const effectiveModel = userModel ?? getMainLoopModel()
      const patch = resolveHostEffortFlagPatch({
        model: effectiveModel,
        effortLevel: settings.effortLevel,
        hasEffortLevel,
        ultracode: settings.ultracode,
        hasUltracode,
      })
      if (
        patch.clearEffort ||
        patch.effortValue !== undefined ||
        patch.ultracode !== undefined
      ) {
        this.config.setAppState(prev => {
          let next = prev
          if (patch.clearEffort) {
            if (
              !sessionEffortEquals(next.sessionEffort, DEFAULT_SESSION_EFFORT)
            ) {
              next = {
                ...next,
                sessionEffort: DEFAULT_SESSION_EFFORT,
                settingsEffortTable:
                  teSettingsEffortTable() ?? next.settingsEffortTable,
              }
            }
          }
          if (patch.effortValue !== undefined) {
            const targetSessionEffort = levelSessionEffort(patch.effortValue)
            if (!sessionEffortEquals(next.sessionEffort, targetSessionEffort)) {
              next = {
                ...next,
                sessionEffort: targetSessionEffort,
                settingsEffortTable:
                  teSettingsEffortTable() ?? next.settingsEffortTable,
              }
            }
          }
          if (patch.ultracode !== undefined) {
            if (next.ultracode !== patch.ultracode) {
              next = { ...next, ultracode: patch.ultracode }
            }
          }
          return next
        })
      }
      if (patch.unpin) {
        unpinAllEffortLaunchPins()
      }
    }
    return true
  }

  private async *submitMessageInner(
    prompt: string | ContentBlockParam[],
    options?: SubmitMessageOptions,
    hostTurnRuntime?: QueryEngineHostTurnRuntime,
  ): AsyncGenerator<SDKMessage, HostTurnReturn | undefined, unknown> {
    if (hostTurnRuntime?.sticky.flagSettings !== undefined) {
      let stickyFlags = hostTurnRuntime.sticky.flagSettings
      if (
        this.setModelSupersededFlagModel &&
        Object.hasOwn(stickyFlags, 'model')
      ) {
        const { model: _supersededModel, ...rest } = stickyFlags
        stickyFlags = rest
      }
      this.applyFlagSettingsOverlay(stickyFlags)
    }
    const prep = yield* prepareQueryTurn(
      this.turnState,
      prompt,
      options,
      hostTurnRuntime,
    )
    if (prep.kind === 'early_return') {
      return prep.hostReturn
    }
    if (!prep.prepared.shouldQuery) {
      const result = yield* emitLocalCommandResult({
        state: this.turnState,
        messagesFromUserInput: prep.prepared.messagesFromUserInput,
        messages: prep.prepared.messages,
        persistSession: prep.prepared.persistSession,
        startTime: prep.prepared.startTime,
        resultText: prep.prepared.resultText,
        mainLoopModel: prep.prepared.mainLoopModel,
        initialAppStateFastMode: prep.prepared.initialAppStateFastMode,
      })
      if (
        typeof prompt === 'string' &&
        /^\/(clear|reset|new)\b/i.test(prompt.trim())
      ) {
        this.clearRetainedToolResults()
      }
      return result
    }
    return yield* runQueryTurnStreamLoop(this.turnState, prep.prepared, options)
  }

  /** Close the `HostEngine` gate (`Ye`): already-queued turns drain, new turns drop with warn. */
  close(): void {
    this.runInBoundSession(() => {
      this.hostEngine.close()
    })
  }

  isClosed(): boolean {
    return this.hostEngine.isClosed()
  }

  turnCount(): number {
    return this.hostEngine.turnCount()
  }

  pendingTurnCount(): number {
    return this.hostEngine.pendingTurnCount()
  }

  interrupt(
    reason?: string,
    source?: InterruptHookSource,
  ): Promise<{ still_queued: string[] }> {
    return this.runInBoundSession(() => {
      const ownsAbortController =
        this.abortController !== this.config.abortController
      // Only abort internally-owned controllers here; never poison an
      // externally-supplied `config.abortController` (let `hostEngine.interrupt`
      // abort only the per-turn `HostEngine` AbortController so queued and
      // future turns continue cleanly).
      if (ownsAbortController) {
        this.lastInterruptedAbortController = this.abortController
        if (!this.abortController.signal.aborted) {
          if (reason === 'shutdown') {
            this.abortController.abort(createAbortErrorReason('shutdown'))
          } else if (reason === 'remote-cancel') {
            this.abortController.abort(
              remoteCancelAbortReason(source ?? 'user'),
            )
          } else if (reason === 'remote-rewind') {
            this.abortController.abort(remoteRewindAbortReason())
          } else if (reason === 'send-now') {
            this.abortController.abort(
              createInterruptAbortReason(
                'remote-cancel',
                clientInterruptLabel({
                  source: source ?? 'user',
                  isSendNow: true,
                }),
              ),
            )
          } else if (reason === 'permission-denied') {
            this.abortController.abort(systemPermissionDeniedAbortReason())
          } else if (reason === 'permission-denied-client') {
            this.abortController.abort(
              systemPermissionDeniedAbortReason('client'),
            )
          } else if (reason === 'user-permission-denied-terminal') {
            this.abortController.abort(
              userPermissionDeniedAbortReason('terminal'),
            )
          } else if (reason === 'user-permission-denied-client') {
            this.abortController.abort(
              userPermissionDeniedAbortReason('client'),
            )
          } else if (reason !== undefined) {
            this.abortController.abort(
              typeof DOMException !== 'undefined'
                ? new DOMException(reason, 'AbortError')
                : new Error(reason),
            )
          } else {
            this.abortController.abort()
          }
        }
      }
      return this.hostEngine.interrupt(reason, source)
    })
  }

  /** Reset the abort controller so the next submitMessage() call can start
   *  with a fresh, non-aborted signal. Must be called after interrupt(). */
  resetAbortController(): void {
    this.runInBoundSession(() => {
      this.abortController = createAbortController()
      this.lastInterruptedAbortController = null
    })
  }

  /** Expose the current abort signal for external consumers (e.g. ACP bridge). */
  getAbortSignal(): AbortSignal {
    return this.abortController.signal
  }

  getMessages(): readonly Message[] {
    return this.mutableMessages
  }

  getReadFileState(): FileStateCache {
    return this.readFileState
  }

  /**
   * Official 2.1.336 #156: Clear retained `toolUseResult` payloads and cached
   * read-file state after `/clear` so old tool results do not stay pinned in memory.
   */
  clearRetainedToolResults(): void {
    for (const msg of this.mutableMessages) {
      if (
        msg.type === 'user' &&
        'toolUseResult' in msg &&
        msg.toolUseResult !== undefined
      ) {
        ;(msg as { toolUseResult?: unknown }).toolUseResult = undefined
      }
    }
    this.readFileState.clear()
  }

  getSessionId(): string {
    return this.runInBoundSession(() => getSessionId())
  }

  setModel(model: string | null | undefined): void {
    this.runInBoundSession(() => {
      this.hostEngine.dispatch({ type: 'set_model', model })
    })
  }

  setPermissionMode(mode: string): Promise<void> {
    return this.runInBoundSession(() => this.hostEngine.setPermissionMode(mode))
  }

  setMaxThinkingTokens(max: number | null | undefined): Promise<void> {
    return this.runInBoundSession(() =>
      this.hostEngine.setMaxThinkingTokens(max),
    )
  }

  applyFlagSettings(settings: Record<string, unknown>): Promise<void> {
    return this.runInBoundSession(() =>
      this.hostEngine.applyFlagSettings(settings),
    )
  }

  seedReadState(path: string, seed: unknown): Promise<void> {
    return this.runInBoundSession(() =>
      this.hostEngine.seedReadState(path, seed),
    )
  }

  streamInput(source: AsyncIterable<Record<string, unknown>>): Promise<void> {
    return this.runInBoundSession(() => this.hostEngine.streamInput(source))
  }

  /**
   * Refresh dynamic per-turn configuration fields on a long-lived session
   * `QueryEngine` (e.g. headless print refreshing live MCP clients, tools,
   * commands, CWD, or per-turn orphaned permissions between turns).
   */
  updateConfig(patch: Partial<QueryEngineConfig>): void {
    this.runInBoundSession(() => {
      this.config = { ...this.config, ...patch }
      if ('orphanedPermission' in patch) {
        this.hasHandledOrphanedPermission = false
      }
      if (patch.abortController !== undefined) {
        this.abortController = patch.abortController
        this.lastInterruptedAbortController = null
      }
    })
  }
}

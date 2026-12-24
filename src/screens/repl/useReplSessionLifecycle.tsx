import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js';
import { feature } from 'bun:bundle';
import type { UUID } from 'crypto';
import { dirname } from 'path';
import * as React from 'react';
import { useCallback, useEffect, useRef } from 'react';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js';
import {
  getOriginalCwd,
  getSessionId,
  setCostStateForRestore,
  setOriginalCwd,
  switchSession,
} from '../../bootstrap/state.js';
import type { ResumeEntrypoint } from '../../commands.js';
import { openColdResumeQuotaIfNeeded } from '../../components/ColdResumeQuotaDialog.js';
import { ExitFlow } from '../../components/ExitFlow.js';
import type { Notification } from '../../context/notifications.js';
import { getStoredSessionCosts, resetCostState, saveCurrentSessionCosts } from '../../cost-tracker.js';
import type { DialogStore, RequestDialog } from '../../dialog/index.js';
import { openResumeReturnIfNeeded } from '../../dialog/index.js';
import { restoreArtifactStateOnResume } from '../../services/artifactAutoReact/conversationBoundary.js';
import {
  applyCodeModePlan,
  type didSessionEndDuringCodeModeScript,
  endMainThreadConversation,
  mergeCodeModeReplySideEffects,
  planCodeModeFromSession,
  shouldAutoStartCodeModeTurnAfterCommand,
} from '../../services/codeMode/executor.js';
import { REPL_MAIN_THREAD_KEY } from '../../services/codeMode/constants.js';
import { getReplSessions } from '../../services/codeMode/replSessions.js';
import type { AppState } from '../../state/AppStateStore.js';
import type { Store } from '../../state/store.js';
import { setTerminalSubagentResumeHandler } from '../../tasks/LocalAgentTask/LocalAgentTask.js';
import { restoreRemoteAgentTasks } from '../../tasks/RemoteAgentTask/RemoteAgentTask.js';
import type { TaskState } from '../../tasks/types.js';
import { asSessionId } from '../../types/ids.js';
import type { LogOption } from '../../types/logs.js';
import type { Message as MessageType } from '../../types/message.js';
import { isAgentSwarmsEnabled } from '../../utils/agentSwarmsEnabled.js';
import { countUserPromptsInMessages } from '../../utils/attribution.js';
import { clearHeldClearedDraft } from '../../utils/clearedDraftHold.js';
import { isBgSession, updateSessionName } from '../../utils/concurrentSessions.js';
import type { PastedContent } from '../../utils/config.js';
import { deserializeMessagesWithInterruptDetection } from '../../utils/conversationRecovery.js';
import { getCwd } from '../../utils/cwd.js';
import { logForDebugging } from '../../utils/debug.js';
import { listExitBackgroundItems } from '../../utils/exitBackgroundItems.js';
import { exitPromptShutdown } from '../../utils/exitPromptShutdown.js';
import { copyFileHistoryForResume } from '../../utils/fileHistory.js';
import type { FileStateCache } from '../../utils/fileStateCache.js';
import { executeSessionEndHooks, getSessionEndHooksBoundMs, getSessionEndHookTimeoutMs } from '../../utils/hooks.js';
import { formatOutsideReplHookFailures } from '../../utils/hooks/hookErrorDisplay.js';
import type { MessageQueueInstance, SetAppState } from '../../utils/messageQueueManager.js';
import { createSystemMessage, createUserMessage } from '../../utils/messages.js';
import { copyPlanForFork, copyPlanForResume } from '../../utils/plans.js';
import {
  createInstalledPluginsAdoptionWatcher,
  snapshotInstalledPluginIds,
} from '../../utils/plugins/installedPluginsManager.js';
import {
  ensurePluginAgentLoadedForResume,
  mergeCliAgentsIntoDefinitions,
  refreshActivePlugins,
} from '../../utils/plugins/refresh.js';
import type { QueryGuard } from '../../utils/QueryGuard.js';
import { setCwd } from '../../utils/Shell.js';
import {
  computeStandaloneAgentContext,
  exitRestoredWorktree,
  restoreAgentFromSession,
  restoreSessionStateFromLog,
  restoreWorktreeForResume,
} from '../../utils/sessionRestore.js';
import { processSessionStartHooks, takeInitialUserMessage } from '../../utils/sessionStart.js';
import {
  adoptResumedSessionFile,
  clearSessionMetadata,
  createMissingEarlierMessagesWarning,
  hasMissingEarlierMessages,
  resetSessionFilePointer,
  restoreSessionMetadata,
  saveWorktreeState,
  stripUnresumedInterruptedMessages,
} from '../../utils/sessionStorage.js';
import { resetTeamLeadVerificationOnSessionBoundary } from '../../utils/teammateMailbox.js';
import { tokenCountFromLastAPIResponse } from '../../utils/tokens.js';
import { type ContentReplacementState, reconstructContentReplacementState } from '../../utils/toolResultStorage.js';
import { getCurrentWorktreeSession, resolveWorktreeExitTargetDir } from '../../utils/worktree.js';
import { extractResumedDanglingReplToolUseIds, extractResumedToolUseIds } from './replHelpers.js';
import type { InFlightTitleRequest, TitleFallback } from './runReplTurn.js';
import type { DeferredAdoptResumeRefs, PkeState, SetToolJSXArgs } from './types.js';
import { isCoordinatorModeEnvEnabled, syncCoordinatorModeEnvFromSession } from '../../utils/residualFinalEnvGates.js';

/**
 * Official 2.1.337 (#385, `chunk-84g9fb67.js@407880` `runSessionStartHooksOfNewPlugins`):
 * Reload active plugins into AppState and run `SessionStart` hooks ONLY for the
 * newly adopted plugin IDs (never re-running user/project/already-loaded hooks).
 */
export async function adoptNewlyInstalledPlugins(params: {
  added: readonly string[];
  setAppState: SetAppState;
  sessionId: string;
  agentType: string | undefined;
  model: string;
  messages: MessageType[];
  setMessages: (action: React.SetStateAction<MessageType[]>) => void;
  refreshPlugins?: typeof refreshActivePlugins;
  runSessionStartHooks?: typeof processSessionStartHooks;
}): Promise<void> {
  const {
    added,
    setAppState,
    sessionId,
    agentType,
    model,
    messages,
    setMessages,
    refreshPlugins = refreshActivePlugins,
    runSessionStartHooks = processSessionStartHooks,
  } = params;
  if (added.length === 0) return;
  await refreshPlugins(setAppState);
  const addedSet = new Set(added);
  const hookMessages = await runSessionStartHooks('startup', {
    sessionId,
    agentType,
    model,
    messages,
    newPluginsOnly: {
      owed: plugins => plugins.filter(p => addedSet.has(p.pluginId)),
    },
  });
  if (hookMessages.length > 0) {
    setMessages(prev => [...prev, ...hookMessages]);
  }
}

/**
 * Manages REPL session lifecycle transitions: `/resume` & `/branch` (`resume`),
 * resume-return / cold-resume quota dialogs (`offerResumeReturnIfNeeded`),
 * and interactive exit / bg detach (`handleExit`).
 */
export function useReplSessionLifecycle(params: {
  store: Store<AppState>;
  setAppState: SetAppState;
  requestDialog: RequestDialog;
  dialogStore: DialogStore;
  messageQueue: MessageQueueInstance;
  queryGuard: QueryGuard;
  messagesRef: React.RefObject<MessageType[]>;
  initialMessages: MessageType[] | undefined;
  initialMessage: AppState['initialMessage'];
  initialMainThreadAgentDefinition: AgentDefinition | undefined;
  mainThreadAgentDefinition: AgentDefinition | undefined;
  setMainThreadAgentDefinition: React.Dispatch<React.SetStateAction<AgentDefinition | undefined>>;
  mainLoopModel: string;
  addNotification: (notif: Notification) => void;
  setMessages: (action: React.SetStateAction<MessageType[]>) => void;
  setSubmitCount: React.Dispatch<React.SetStateAction<number>>;
  setToolJSX: (args: SetToolJSXArgs) => void;
  setInputValue: (value: string) => void;
  setPastedContents: React.Dispatch<React.SetStateAction<Record<number, PastedContent>>>;
  setConversationId: React.Dispatch<React.SetStateAction<string>>;
  setAbortController: (ac: AbortController | null) => void;
  resetLoadingState: () => void;
  repinScroll: (force?: boolean, reason?: string) => void;
  restoreReadFileState: (messages: MessageType[], cwd: string) => void;
  readFileState: React.RefObject<FileStateCache>;
  bashTools: React.RefObject<Set<string>>;
  bashHosts: React.RefObject<Set<string>>;
  bashToolsProcessedIdx: React.RefObject<number>;
  fileHistoryCopyPromiseRef: React.RefObject<Promise<void> | null>;
  haikuTitleAttemptedRef: React.RefObject<boolean>;
  titleFallbackRef: React.RefObject<TitleFallback | undefined>;
  titleRequestRef: React.RefObject<InFlightTitleRequest | null>;
  setHaikuTitle: React.Dispatch<React.SetStateAction<string | undefined>>;
  contentReplacementStateRef: { current: ContentReplacementState | undefined };
  deferredResumeRefs: React.RefObject<DeferredAdoptResumeRefs>;
  codeModeAutoBackgroundEligibleRef: React.RefObject<boolean>;
  codeModeInterruptedByEscRef: React.RefObject<boolean>;
  resumeReturnCompactRef: React.RefObject<() => void>;
  resumeReturnClearRef: React.RefObject<() => void>;
  setPke: React.Dispatch<React.SetStateAction<PkeState>>;
  /** Official 2.1.354 (#133): record user prompt UUIDs loaded from before a resume or `/branch`. */
  preResumeMessageUuidsRef?: React.RefObject<Set<string>>;
}): {
  offerResumeReturnIfNeeded: (msgs: readonly MessageType[]) => void;
  resume: (
    sessionId: UUID,
    log: LogOption,
    entrypoint: ResumeEntrypoint,
    options?: { skipSessionLoadHook?: boolean },
  ) => Promise<void>;
  handleExit: () => Promise<void>;
} {
  const {
    store,
    setAppState,
    requestDialog,
    dialogStore,
    messageQueue,
    queryGuard,
    messagesRef,
    initialMessages,
    initialMessage,
    initialMainThreadAgentDefinition,
    mainThreadAgentDefinition,
    setMainThreadAgentDefinition,
    mainLoopModel,
    addNotification,
    setMessages,
    setSubmitCount,
    setToolJSX,
    setInputValue,
    setPastedContents,
    setConversationId,
    setAbortController,
    resetLoadingState,
    repinScroll,
    restoreReadFileState,
    readFileState,
    bashTools,
    bashHosts,
    bashToolsProcessedIdx,
    fileHistoryCopyPromiseRef,
    haikuTitleAttemptedRef,
    titleFallbackRef,
    titleRequestRef,
    setHaikuTitle,
    contentReplacementStateRef,
    deferredResumeRefs,
    codeModeAutoBackgroundEligibleRef,
    codeModeInterruptedByEscRef,
    resumeReturnCompactRef,
    resumeReturnClearRef,
    setPke,
    preResumeMessageUuidsRef,
  } = params;

  const offerResumeReturnIfNeeded = useCallback(
    (msgs: readonly MessageType[]) => {
      void (async () => {
        const coldResult = await openColdResumeQuotaIfNeeded({
          requestDialog,
          dialogStore,
          messages: msgs,
          model: String(store.getState().mainLoopModel ?? ''),
          trigger: 'resume',
          estimateTokens: estimateMsgs => tokenCountFromLastAPIResponse(estimateMsgs as MessageType[]),
          startNewConversation: () => resumeReturnClearRef.current(),
          resumeFromSummary: () => resumeReturnCompactRef.current(),
        });
        if (coldResult !== 'skipped') return;
        await openResumeReturnIfNeeded({
          requestDialog,
          dialogStore,
          messages: msgs,
          estimateTokens: estimateMsgs => tokenCountFromLastAPIResponse(estimateMsgs as MessageType[]),
          runCompact: () => resumeReturnCompactRef.current(),
        });
      })();
    },
    [requestDialog, dialogStore, store, resumeReturnClearRef, resumeReturnCompactRef],
  );

  // Official 2.1.337 (#385): watch installed_plugins.json so plugins installed
  // from another terminal or by startup SessionStart hooks are adopted into this
  // open session automatically: reload active plugins into AppState and dispatch
  // SessionStart hooks ONLY for the newly adopted plugins.
  // Snapshot baseline synchronously before effects/startup hooks can race.
  const pluginAdoptionWatcherRef = useRef<ReturnType<typeof createInstalledPluginsAdoptionWatcher> | null>(null);
  if (pluginAdoptionWatcherRef.current === null) {
    // Official 2.1.337 (#385): snapshot baseline from the same global
    // `installed_plugins.json` domain polled by `watcher.pollNewPlugins()` so
    // plugins scoped to other projects never false-trigger on mount.
    pluginAdoptionWatcherRef.current = createInstalledPluginsAdoptionWatcher(snapshotInstalledPluginIds());
  }
  const adoptPollingInFlightRef = useRef(false);
  const adoptionContextRef = useRef({
    setAppState,
    agentType: mainThreadAgentDefinition?.agentType,
    model: mainLoopModel,
    messagesRef,
    setMessages,
  });
  adoptionContextRef.current = {
    setAppState,
    agentType: mainThreadAgentDefinition?.agentType,
    model: mainLoopModel,
    messagesRef,
    setMessages,
  };
  useEffect(() => {
    const watcher = pluginAdoptionWatcherRef.current;
    if (!watcher) return;
    const poll = () => {
      if (adoptPollingInFlightRef.current) return;
      try {
        const added = watcher.pollNewPlugins();
        if (added.length === 0) return;
        adoptPollingInFlightRef.current = true;
        logForDebugging(`[plugins] Adopted ${added.length} newly installed plugin(s): ${added.join(', ')}`);
        const ctx = adoptionContextRef.current;
        void adoptNewlyInstalledPlugins({
          added,
          setAppState: ctx.setAppState,
          sessionId: getSessionId(),
          agentType: ctx.agentType,
          model: ctx.model,
          messages: ctx.messagesRef.current,
          setMessages: ctx.setMessages,
        })
          .catch(err => {
            logForDebugging(
              `[plugins] Failed to activate adopted plugin(s): ${err instanceof Error ? err.message : String(err)}`,
            );
          })
          .finally(() => {
            adoptPollingInFlightRef.current = false;
          });
      } catch {
        adoptPollingInFlightRef.current = false;
      }
    };
    // Poll once on mount to adopt any plugins installed by startup SessionStart hooks.
    poll();
    const timer = setInterval(poll, 30_000);
    return () => {
      clearInterval(timer);
    };
  }, []);

  // Official 2.1.337 (#336): register terminal-mode subagent resume handler so
  // parked background subagents wake via `resumeAgentBackground` when a Monitor
  // watch they were waiting on terminates.
  useEffect(() => {
    setTerminalSubagentResumeHandler((agentId, notice) => {
      const refs = deferredResumeRefs.current;
      const resumeFn = refs.resumeAgentBackground;
      const getCtx = refs.getToolUseContext;
      const canUseTool = refs.canUseTool;
      const model = refs.mainLoopModel ?? mainLoopModel;
      if (!resumeFn || !getCtx || !canUseTool) return;
      const toolUseContext = getCtx(messagesRef.current, [], new AbortController(), model);
      void resumeFn({
        agentId,
        prompt: notice,
        toolUseContext,
        canUseTool,
        promptIsMeta: true,
        promptOrigin: { kind: 'task-notification' },
      }).catch(err => {
        logForDebugging(
          `[subagent-resume] resumeAgentBackground failed for ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    });
    return () => {
      setTerminalSubagentResumeHandler(undefined);
    };
  }, [deferredResumeRefs, mainLoopModel, messagesRef]);

  // densable iXg(Gm, Gxt) — after session load, not picker intercept.
  const resumeReturnOfferedRef = useRef(false);
  useEffect(() => {
    if (resumeReturnOfferedRef.current) return;
    if ((initialMessages?.length ?? 0) === 0) return;
    if (initialMessage !== null) {
      resumeReturnOfferedRef.current = true;
      return;
    }
    resumeReturnOfferedRef.current = true;
    offerResumeReturnIfNeeded(initialMessages ?? []);
  }, [initialMessages, initialMessage, offerResumeReturnIfNeeded]);

  const resume = useCallback(
    async (
      sessionId: UUID,
      log: LogOption,
      entrypoint: ResumeEntrypoint,
      options?: { skipSessionLoadHook?: boolean },
    ) => {
      const resumeStart = performance.now();
      const prevSessionId = getSessionId();
      try {
        // Official 2.1.333 (#176): allow `session.load` mod hooks to veto `/resume` or `/branch`.
        // Skip when already dispatched via `$.session.load` hostOp so hooks only fire once.
        if (!options?.skipSessionLoadHook) {
          try {
            const { dispatchSessionLoadHook } = await import('../../utils/plugins/functionHooks/promptAndSession.js');
            const loadVerdict = await dispatchSessionLoadHook(
              {
                id: sessionId,
                messages: log.messages,
                kind: entrypoint === 'fork' ? 'branch' : 'resume',
              },
              async () => ({ id: sessionId }),
            );
            if ('skip' in loadVerdict && typeof loadVerdict.skip === 'string') {
              addNotification({
                key: 'session-load-vetoed',
                priority: 'immediate',
                color: 'warning',
                text: loadVerdict.skip,
              });
              return;
            }
          } catch {
            // hook failure must not break resume
          }
        }
        const codeModePlan = planCodeModeFromSession(
          {
            replMode: (log as { replMode?: boolean }).replMode,
            sessionId,
            withinSession: true,
            source: 'store',
            permissionMode: store.getState().toolPermissionContext.mode,
            messages: log.messages as unknown as Parameters<typeof didSessionEndDuringCodeModeScript>[0],
          },
          notice => {
            addNotification({
              key: 'code-mode-resume-notice',
              priority: 'medium',
              wrap: true,
              text: notice,
            });
          },
        );
        if (codeModePlan.refused) {
          addNotification({
            key: 'code-mode-resume-refused',
            kind: 'warning',
            priority: 'immediate',
            wrap: true,
            color: 'warning',
            text: codeModePlan.refused,
          });
          throw new Error(codeModePlan.refused);
        }
        applyCodeModePlan(codeModePlan);
        codeModeAutoBackgroundEligibleRef.current = codeModePlan.autoBackgroundEligible === true;
        const waitForNextPromptAfterCodeModeResume =
          codeModePlan.waitForNextPrompt === true ||
          !shouldAutoStartCodeModeTurnAfterCommand({
            interruptedByEsc: codeModeInterruptedByEscRef.current,
            commandName: 'resume',
            isLocalCommand: true,
          });
        if (codeModePlan.interruptedScriptNotice) {
          addNotification({
            key: 'code-mode-interrupted-script',
            kind: 'warning',
            priority: 'medium',
            wrap: true,
            color: 'warning',
            text: codeModePlan.interruptedScriptNotice,
          });
        }
        if (waitForNextPromptAfterCodeModeResume) {
          logForDebugging(
            '[resume] Code Mode session ended during a script — skipping auto-continue and waiting for next prompt',
          );
          setAppState(prev => (prev.initialMessage ? { ...prev, initialMessage: null } : prev));
        }

        const { messages, turnInterruptionState } = deserializeMessagesWithInterruptDetection(log.messages);
        const logTranscriptEntries = log.messages as unknown as Parameters<typeof hasMissingEarlierMessages>[0];
        const logTranscriptMap = new Map(
          logTranscriptEntries
            .filter(entry => typeof entry?.uuid === 'string')
            .map(entry => [entry.uuid, entry] as const),
        );
        if (hasMissingEarlierMessages(logTranscriptEntries, logTranscriptMap)) {
          const warningEntry = createMissingEarlierMessagesWarning();
          messages.unshift(createSystemMessage(warningEntry.content, 'warning'));
        }
        if (codeModePlan.interruptedScriptNotice) {
          const mergedSideEffects = mergeCodeModeReplySideEffects([
            {
              toolUseId: 'resume',
              hookContexts: [codeModePlan.interruptedScriptNotice],
            },
          ]);
          for (const ctxNote of mergedSideEffects.hookContexts) {
            messages.push(createSystemMessage(ctxNote, 'warning'));
          }
        }
        if (turnInterruptionState.kind === 'interrupted_prompt') {
          stripUnresumedInterruptedMessages(messages, turnInterruptionState);
        }

        if (entrypoint !== 'fork') {
          const resumedToolUseIds = extractResumedToolUseIds(messages);
          getReplSessions().bringBackRewound(REPL_MAIN_THREAD_KEY, resumedToolUseIds);
          if (sessionId !== prevSessionId) {
            const keepToolUseIds = extractResumedDanglingReplToolUseIds(messages);
            endMainThreadConversation('another conversation was resumed', keepToolUseIds, {
              removeByFilter: predicate =>
                messageQueue.removeByFilter(cmd =>
                  predicate(cmd as unknown as Parameters<typeof predicate>[0]),
                ) as unknown as ReturnType<
                  NonNullable<Parameters<typeof endMainThreadConversation>[2]>['removeByFilter']
                >,
            });
          }
        }

        if (feature('COORDINATOR_MODE')) {
          /* eslint-disable @typescript-eslint/no-require-imports */
          const coordinatorModule =
            require('../../coordinator/coordinatorMode.js') as typeof import('../../coordinator/coordinatorMode.js');
          /* eslint-enable @typescript-eslint/no-require-imports */
          const warning =
            typeof coordinatorModule?.matchSessionMode === 'function'
              ? coordinatorModule.matchSessionMode(log.mode)
              : syncCoordinatorModeEnvFromSession(log.mode);
          if (warning) {
            /* eslint-disable @typescript-eslint/no-require-imports */
            const { getAgentDefinitionsWithOverrides, getActiveAgentsFromList } =
              require('src/tools/AgentTool/loadAgentsDir.js') as typeof import('src/tools/AgentTool/loadAgentsDir.js');
            /* eslint-enable @typescript-eslint/no-require-imports */
            getAgentDefinitionsWithOverrides.cache.clear?.();
            const freshAgentDefs = await getAgentDefinitionsWithOverrides(getOriginalCwd());

            setAppState(prev => {
              const cliAgents = prev.agentDefinitions.allAgents.filter(a => a.source === 'flagSettings');
              const mergedDefs = mergeCliAgentsIntoDefinitions(
                {
                  ...freshAgentDefs,
                  allAgents: freshAgentDefs.allAgents,
                  activeAgents: getActiveAgentsFromList(freshAgentDefs.allAgents),
                },
                cliAgents,
              );
              return {
                ...prev,
                agentDefinitions: mergedDefs,
              };
            });
            messages.push(createSystemMessage(warning, 'warning'));
          }
        }

        const sessionEndTimeoutMs = getSessionEndHookTimeoutMs();
        const sessionEndBoundMs = getSessionEndHooksBoundMs();
        try {
          await executeSessionEndHooks('resume', {
            getAppState: () => store.getState(),
            setAppState,
            signal: AbortSignal.timeout(sessionEndBoundMs),
            timeoutMs: sessionEndTimeoutMs,
          });
        } catch (sessionEndError) {
          const formatted = formatOutsideReplHookFailures('SessionEnd', [
            {
              command: 'SessionEnd',
              succeeded: false,
              output: sessionEndError instanceof Error ? sessionEndError.message : String(sessionEndError),
            },
          ]);
          for (const errText of formatted) {
            addNotification({
              key: 'session-end-hook-error',
              text: errText,
              color: 'error',
              priority: 'high',
            });
          }
        }

        const hookMessages = await processSessionStartHooks(entrypoint === 'fork' ? 'fork' : 'resume', {
          sessionId,
          agentType: mainThreadAgentDefinition?.agentType,
          model: mainLoopModel,
          messages,
        });

        // Official 2.1.335 (#51): reconstruct artifact read versions and pathPins
        // from the resumed (possibly compacted) transcript and persist into AppState.
        try {
          const restoredArtifacts = restoreArtifactStateOnResume(messages);
          setAppState(prev => ({
            ...prev,
            artifactReadVersions: restoredArtifacts.artifactReadVersions,
            artifactReadObservers: restoredArtifacts.artifactReadObservers,
          }));
        } catch {
          // best-effort artifact state restoration
        }

        messages.push(...hookMessages);
        const initialUserMessage = takeInitialUserMessage();
        if (initialUserMessage && !waitForNextPromptAfterCodeModeResume) {
          messages.push(
            createUserMessage({
              content: initialUserMessage,
            }),
          );
        }
        if (entrypoint === 'fork') {
          void copyPlanForFork(log, asSessionId(sessionId));
        } else {
          void copyPlanForResume(log, asSessionId(sessionId));
        }

        const effectiveAgentDefinitions = await ensurePluginAgentLoadedForResume({
          resumedAgentName: log.agentSetting,
          mainThreadAgentDefinition: initialMainThreadAgentDefinition,
          agentDefinitions: store.getState().agentDefinitions,
          cwd: log.projectPath ?? getOriginalCwd(),
        });
        if (effectiveAgentDefinitions !== store.getState().agentDefinitions) {
          setAppState(prev => ({
            ...prev,
            agentDefinitions: effectiveAgentDefinitions,
          }));
        }

        const { agentDefinition: restoredAgent } = restoreAgentFromSession(
          log.agentSetting,
          initialMainThreadAgentDefinition,
          effectiveAgentDefinitions,
        );
        setMainThreadAgentDefinition(restoredAgent);
        setAppState(prev => ({ ...prev, agent: restoredAgent?.agentType }));

        setAppState(prev => ({
          ...prev,
          standaloneAgentContext: computeStandaloneAgentContext(
            log.agentName,
            log.agentColor,
            prev.standaloneAgentContext?.prideGradient,
          ),
        }));
        void updateSessionName(log.agentName);

        if (entrypoint !== 'fork') {
          readFileState.current.clear();
          bashTools.current.clear();
          bashHosts.current.clear();
          bashToolsProcessedIdx.current = 0;
        }

        restoreReadFileState(messages, log.projectPath ?? getOriginalCwd());

        resetLoadingState();
        setAbortController(null);

        setConversationId(sessionId);

        const targetSessionCosts = getStoredSessionCosts(sessionId);
        saveCurrentSessionCosts();
        resetCostState();

        switchSession(
          asSessionId(sessionId),
          log.fullPath ? dirname(log.fullPath) : null,
          entrypoint === 'fork' ? 'fork' : 'resume',
        );
        resetTeamLeadVerificationOnSessionBoundary();
        if (log.fileHistorySnapshots) {
          const copyPromise = copyFileHistoryForResume(log).finally(() => {
            if (fileHistoryCopyPromiseRef.current === copyPromise) {
              fileHistoryCopyPromiseRef.current = null;
            }
          });
          fileHistoryCopyPromiseRef.current = copyPromise;
          void copyPromise;
        }
        const { renameRecordingForSession } = await import('../../utils/asciicast.js');
        await renameRecordingForSession();
        await resetSessionFilePointer();
        if (isAgentSwarmsEnabled()) {
          const { rekeySessionTeamInSession } = await import('../../utils/swarm/sessionTeam.js');
          const rekeyedTeam = await rekeySessionTeamInSession();
          if (rekeyedTeam) {
            setAppState(prev => ({
              ...prev,
              teamContext: rekeyedTeam.teamContext,
            }));
          }
        }

        const { takeRestoredWorkerForPlanResume, preparePlanModeRestoreOnInteractiveResume } =
          require('../../utils/permissions/planModeResume.js') as typeof import('../../utils/permissions/planModeResume.js');
        restoreSessionStateFromLog(log, setAppState, {
          applyPlanModeResume: true,
          restoredWorker: takeRestoredWorkerForPlanResume(),
          forkSession: entrypoint === 'fork',
          planModeResumeLane: 'interactive',
        });
        const applyInteractivePlanModeRestore = await preparePlanModeRestoreOnInteractiveResume({
          storedPermissionMode: log.permissionMode,
          messages: log.messages as import('../../utils/permissions/planModeResume.js').TranscriptPlanScanMessage[],
          forkSession: entrypoint === 'fork',
          permissionModeSuppliedOnInvocation: false,
          lane: 'interactive_slash',
        });
        setAppState(prev => {
          const nextCtx = applyInteractivePlanModeRestore(prev.toolPermissionContext);
          return nextCtx ? { ...prev, toolPermissionContext: nextCtx } : prev;
        });

        clearSessionMetadata();
        restoreSessionMetadata(log);

        haikuTitleAttemptedRef.current = true;
        titleFallbackRef.current = undefined;
        if (titleRequestRef.current) {
          if (!titleRequestRef.current.abortController.signal.aborted) {
            titleRequestRef.current.abortController.abort('session_resume');
          }
          titleRequestRef.current = null;
        }
        setHaikuTitle(undefined);

        if (entrypoint !== 'fork') {
          const prevWorktree = getCurrentWorktreeSession();
          exitRestoredWorktree();
          if (prevWorktree) {
            const { targetDir, fellBackFromDeletedOriginalCwd } = resolveWorktreeExitTargetDir(prevWorktree);
            if (fellBackFromDeletedOriginalCwd) {
              try {
                process.chdir(targetDir);
                setCwd(targetDir);
                setOriginalCwd(getCwd());
              } catch {
                // Best-effort fallback when originalCwd was deleted
              }
            }
          }
          restoreWorktreeForResume(log.worktreeSession);
          adoptResumedSessionFile();
          void restoreRemoteAgentTasks({
            abortController: new AbortController(),
            getAppState: () => store.getState(),
            setAppState,
          });
        } else {
          const ws = getCurrentWorktreeSession();
          if (ws) saveWorktreeState(ws);
        }

        if (feature('COORDINATOR_MODE')) {
          /* eslint-disable @typescript-eslint/no-require-imports */
          const { saveMode } = require('../../utils/sessionStorage.js');
          /* eslint-enable @typescript-eslint/no-require-imports */
          saveMode(log.mode ?? (isCoordinatorModeEnvEnabled() ? 'coordinator' : 'normal'));
        }

        if (targetSessionCosts) {
          setCostStateForRestore(targetSessionCosts);
        }

        if (contentReplacementStateRef.current && entrypoint !== 'fork') {
          contentReplacementStateRef.current = reconstructContentReplacementState(
            messages,
            log.contentReplacements ?? [],
          );
        }

        if (preResumeMessageUuidsRef) {
          const preResumeUuids = new Set<string>();
          for (const msg of messages) {
            if (msg.type === 'user' && typeof msg.uuid === 'string') {
              preResumeUuids.add(msg.uuid);
            }
          }
          preResumeMessageUuidsRef.current = preResumeUuids;
        }
        setMessages(() => messages);
        const resumedTurnCount = countUserPromptsInMessages(messages);
        const resumedUserMessageCount = messages.filter(m => m.type === 'user').length;
        setSubmitCount(resumedTurnCount);
        void import('../../utils/plugins/functionHooks/runtimeWave334.js')
          .then(({ setSessionResumedForPromptAttachments, setTranscriptStateTurnIndex }) => {
            setTranscriptStateTurnIndex(resumedUserMessageCount);
            setSessionResumedForPromptAttachments(true);
          })
          .catch(() => {});

        setToolJSX({ jsx: null, shouldHidePromptInput: false, clearLocalJSX: true });
        repinScroll(true, 'session-resume');

        if (entrypoint !== 'fork') {
          setInputValue('');
          setPastedContents({});
          clearHeldClearedDraft();
        }
        // densable 2.1.224 #30 — !fork && log.bridgeSessionId && !already full RC
        // → force RC on. User-off wrote clearBridgeSession tombstone so
        // bridgeSessionId is absent and resume must not silently reconnect.
        // feature() must stay in if condition position (not &&-chained).
        if (feature('BRIDGE_MODE')) {
          if (entrypoint !== 'fork' && log.bridgeSessionId) {
            setAppState(prev => {
              if (prev.replBridgeEnabled && !prev.replBridgeOutboundOnly) return prev;
              return {
                ...prev,
                replBridgeEnabled: true,
                replBridgeOutboundOnly: false,
              };
            });
          }
        }
        if (entrypoint !== 'fork' && !waitForNextPromptAfterCodeModeResume) {
          try {
            const { runOrphanAgentResumePass } = await import('../../utils/orphanAgentResume.js');
            const liveIds = new Set<string>();
            const liveTaskIds = new Set<string>();
            try {
              const tasksSnap = store.getState().tasks ?? {};
              for (const t of Object.values(tasksSnap) as Array<{
                type?: string;
                agentId?: string;
                id?: string;
              }>) {
                if (typeof t?.id === 'string') liveTaskIds.add(t.id);
                if (t?.type === 'local_agent') {
                  if (typeof t.agentId === 'string') liveIds.add(t.agentId);
                  if (typeof t.id === 'string') liveIds.add(t.id);
                }
              }
            } catch {
              /* ignore */
            }
            void runOrphanAgentResumePass({
              messages: messages as never,
              liveAgentIds: liveIds,
              liveTaskIds,
              getState: () => store.getState(),
              subscribe: listener => store.subscribe(listener),
              resumeAgent: async entry => {
                const resumeFn = deferredResumeRefs.current.resumeAgentBackground;
                const ctx = deferredResumeRefs.current.getToolUseContext;
                const can = deferredResumeRefs.current.canUseTool;
                const model = deferredResumeRefs.current.mainLoopModel;
                if (!resumeFn || !ctx || !can || !model) {
                  throw new Error('resume agent context not ready');
                }
                const r = await resumeFn({
                  agentId: entry.agentId,
                  prompt: entry.description ?? '(resumed agent)',
                  toolUseContext: ctx(messages, [], new AbortController(), model) as never,
                  canUseTool: can,
                  continueInterruptedTurn: true,
                });
                const rec =
                  r && typeof r === 'object'
                    ? (r as {
                        alreadyCompleted?: boolean;
                        outputFile?: string;
                      })
                    : undefined;
                return {
                  alreadyCompleted: rec?.alreadyCompleted === true,
                  outputFile: typeof rec?.outputFile === 'string' && rec.outputFile ? rec.outputFile : entry.outputFile,
                };
              },
            }).catch(() => {
              /* best-effort */
            });
          } catch {
            /* best-effort */
          }
        }

        if (entrypoint !== 'fork' && !waitForNextPromptAfterCodeModeResume) {
          offerResumeReturnIfNeeded(messages);
        }

        logEvent('tengu_session_resumed', {
          entrypoint: entrypoint as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          success: true,
          resume_duration_ms: Math.round(performance.now() - resumeStart),
        });
      } catch (error) {
        logEvent('tengu_session_resumed', {
          entrypoint: entrypoint as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          success: false,
        });
        throw error;
      }
    },
    [
      resetLoadingState,
      setAppState,
      offerResumeReturnIfNeeded,
      repinScroll,
      messageQueue,
      store,
      addNotification,
      mainThreadAgentDefinition,
      mainLoopModel,
      initialMainThreadAgentDefinition,
      setMainThreadAgentDefinition,
      restoreReadFileState,
      setAbortController,
      setConversationId,
      setMessages,
      setSubmitCount,
      setToolJSX,
      setInputValue,
      setPastedContents,
      setHaikuTitle,
      readFileState,
      bashTools,
      bashHosts,
      bashToolsProcessedIdx,
      fileHistoryCopyPromiseRef,
      haikuTitleAttemptedRef,
      titleFallbackRef,
      titleRequestRef,
      contentReplacementStateRef,
      deferredResumeRefs,
      codeModeAutoBackgroundEligibleRef,
      codeModeInterruptedByEscRef,
    ],
  );

  const handleExit = useCallback(async () => {
    if (feature('BG_SESSIONS')) {
      if (isBgSession()) {
        const hasConversationTurns = messagesRef.current.some(m => m.type === 'user' || m.type === 'assistant');
        const hasQueuedMessages = messageQueue.getMainThreadLength() > 0;
        const hasWorktree = getCurrentWorktreeSession() !== null;
        const hasBgItems =
          listExitBackgroundItems((store.getState().tasks ?? {}) as Record<string, TaskState>).length > 0;
        let isEmptyBgQuit = !hasConversationTurns && !hasQueuedMessages && !hasWorktree && !hasBgItems;
        const jobDir = process.env.CLAUDE_JOB_DIR;
        if (jobDir) {
          try {
            const { isTerminalState, patchBgJobStateLocked } = await import('../../daemon/jobState.js');
            const short = jobDir.split('/').pop()!;
            await patchBgJobStateLocked(short, state => {
              isEmptyBgQuit =
                isEmptyBgQuit &&
                !state.name &&
                !state.intent &&
                !state.worktreePath &&
                state.template === 'bg' &&
                !state.bridgeSessionId &&
                (state.inFlight?.tasks ?? 0) === 0 &&
                (state.inFlight?.queued ?? 0) === 0;
              if (isTerminalState(state)) return null;
              const now = new Date().toISOString();
              const basePatch = {
                state: 'stopped' as const,
                tempo: 'idle' as const,
                inFlight: undefined,
                needs: undefined,
                firstTerminalAt: state.firstTerminalAt ?? now,
              };
              return isEmptyBgQuit
                ? { ...basePatch, detail: 'empty-quit' }
                : { ...basePatch, detail: 'stopped from session' };
            });
          } catch {}
        }
        const detachMsg = isEmptyBgQuit ? 'empty-quit' : 'Session stopped.';
        process.stdout.write(`\x1B_cc-detach-msg;${detachMsg}\x1B\\\x1B_cc-daemon-detach\x1B\\`);
        setPke({ kind: 'none' });
        return;
      }
    }
    const showWorktree = getCurrentWorktreeSession() !== null;
    const backgroundItems = listExitBackgroundItems((store.getState().tasks ?? {}) as Record<string, TaskState>);
    if (showWorktree || backgroundItems.length > 0) {
      const clearPke = () => setPke({ kind: 'none' });
      setPke({
        kind: 'dialog',
        node: (
          <ExitFlow
            showWorktree={showWorktree}
            backgroundItems={backgroundItems}
            messages={messagesRef.current as never}
            getMessages={() => messagesRef.current as never}
            getIsMidTurn={() => queryGuard.isActive}
            getIsResponseStreaming={() => queryGuard.isRunning}
            isMidTurn={queryGuard.isActive}
            onDone={() => {}}
            onCancel={clearPke}
            getTasks={() => store.getState().tasks as Record<string, unknown> | undefined}
          />
        ),
      });
      return;
    }
    setPke({ kind: 'shutting-down' });
    await exitPromptShutdown({
      messages: messagesRef.current,
      responseStreaming: queryGuard.isRunning,
    });
  }, [store, queryGuard, messageQueue, messagesRef, setPke]);

  // Official 2.1.333 (#166, #175, #172): bind `$.session.load` host handler,
  // named `$.session.append` row emitter, and saved-sessions reader (`$.session.read(id)`)
  // for interactive REPL mods.
  useEffect(() => {
    let active = true;
    void import('../../utils/plugins/functionHooks/runtimeWave334.js')
      .then(
        ({
          setSavedSessionsReader,
          setSessionAppendRowHandler,
          setSessionLoadHandler,
          setTranscriptStateTurnIndex,
        }) => {
          if (!active) return;
          setSessionAppendRowHandler(row => {
            if (row.name === undefined) return;
            const attachmentMsg = {
              type: 'attachment',
              uuid: row.uuid as UUID,
              timestamp: row.timestamp,
              attachment: {
                type: 'plugin_named_row',
                name: row.name,
                text: row.text,
                ...(row.data !== undefined ? { data: row.data } : {}),
              },
            } as unknown as MessageType;
            setMessages(prev => [...prev, attachmentMsg]);
          });
          setSessionLoadHandler(async ({ id, messages: replacementMessages }) => {
            if (Array.isArray(replacementMessages)) {
              const nextMsgs = replacementMessages as MessageType[];
              setMessages(() => nextMsgs);
              setTranscriptStateTurnIndex(nextMsgs.filter(m => m.type === 'user').length);
              return { id: id ?? getSessionId() };
            }
            if (typeof id === 'string' && id !== '') {
              try {
                const { getTranscriptPathForSession } = await import('../../utils/sessionStorage.js');
                const { loadTranscriptFromFile } = await import('../../utils/sessionStorage/transcriptLoader.js');
                const loadedLog = await loadTranscriptFromFile(getTranscriptPathForSession(id as UUID));
                await resume(id as UUID, loadedLog, 'slash_command_session_id', {
                  skipSessionLoadHook: true,
                });
                return { id };
              } catch (err) {
                return { skip: err instanceof Error ? err.message : String(err) };
              }
            }
            return { skip: 'session.load requires an id or messages array' };
          });
          setSavedSessionsReader(async id => {
            try {
              const { getTranscriptPathForSession } = await import('../../utils/sessionStorage.js');
              const { loadTranscriptFile } = await import('../../utils/sessionStorage/transcriptLoader.js');
              const loaded = await loadTranscriptFile(getTranscriptPathForSession(id as UUID));
              if (!loaded) return undefined;
              const rows: Array<{
                uuid: string;
                handle: string;
                role: 'user' | 'assistant';
                text: string;
                timestamp: string;
              }> = [];
              for (const entry of loaded.messages.values()) {
                if (entry.type !== 'user' && entry.type !== 'assistant') continue;
                const rawContent = (entry as { message?: { content?: unknown } }).message?.content;
                const text =
                  typeof rawContent === 'string'
                    ? rawContent
                    : Array.isArray(rawContent)
                      ? rawContent
                          .map(b =>
                            b && typeof b === 'object' && 'text' in b
                              ? String((b as { text?: unknown }).text ?? '')
                              : '',
                          )
                          .filter(Boolean)
                          .join('\n')
                      : '';
                rows.push({
                  uuid: entry.uuid,
                  handle: `row:${entry.uuid}`,
                  role: entry.type,
                  text,
                  timestamp: entry.timestamp ?? new Date().toISOString(),
                });
              }
              return rows;
            } catch {
              return undefined;
            }
          });
        },
      )
      .catch(() => {});
    return () => {
      active = false;
      void import('../../utils/plugins/functionHooks/runtimeWave334.js')
        .then(({ setSavedSessionsReader, setSessionAppendRowHandler, setSessionLoadHandler }) => {
          setSessionAppendRowHandler(null);
          setSessionLoadHandler(null);
          setSavedSessionsReader(null);
        })
        .catch(() => {});
    };
  }, [resume, setMessages]);

  return {
    offerResumeReturnIfNeeded,
    resume,
    handleExit,
  };
}

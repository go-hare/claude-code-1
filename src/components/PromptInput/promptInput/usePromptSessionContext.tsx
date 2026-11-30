import { feature } from 'bun:bundle';
import { AccessibilityContext } from '@anthropic/ink';
import { useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { useCommandQueue } from 'src/hooks/useCommandQueue.js';
import { useAppState, useAppStateStore, useMessageQueue, useSetAppState } from 'src/state/AppState.js';
import { AGENT_COLORS, type AgentColorName } from 'src/tools/AgentTool/agentColorManager.js';
import { clampQueueEditIndex, isQueuedCommandEditable } from 'src/utils/messageQueueManager.js';
import { companionReservedColumns } from '../../../buddy/CompanionSprite.js';
import { isBuddyEnabled } from '../../../buddy/enabled.js';
import { useTerminalSize } from '../../../hooks/useTerminalSize.js';
import { getRunningTeammatesSorted } from '../../../tasks/InProcessTeammateTask/InProcessTeammateTask.js';
import type { ToolPermissionContext } from '../../../Tool.js';
import { getGlobalConfig } from '../../../utils/config.js';
import { pdSessionEffort } from '../../../utils/effort.js';
import { isFastModeEnabled } from '../../../utils/fastMode.js';
import { isFullscreenEnvEnabled } from '../../../utils/fullscreen.js';
import { PromptChromeBudgetContext } from '../../FullscreenLayout.js';
import { resolveViewedTask, viewedAgentNameForPlaceholder } from '../viewedAgent.js';
import { PROMPT_FOOTER_LINES } from './types.js';

export function usePromptSessionContext({
  input,
  isLoading,
  toolPermissionContext,
}: {
  input: string;
  isLoading: boolean;
  toolPermissionContext: ToolPermissionContext;
}) {
  const store = useAppStateStore();
  const setAppState = useSetAppState();
  const messageQueue = useMessageQueue();
  const { columns, rows } = useTerminalSize();
  const tasks = useAppState(s => s.tasks);
  const teamContext = useAppState(s => s.teamContext);
  const queuedCommands = useCommandQueue();
  const queueEditIndex = useAppState(s => s.queueEditIndex);
  const setQueueEditIndex = useCallback(
    (index: number | null) => {
      setAppState(prev => (prev.queueEditIndex === index ? prev : { ...prev, queueEditIndex: index }));
    },
    [setAppState],
  );
  const prevInputForQueueEditRef = useRef(input);
  useEffect(() => {
    if (prevInputForQueueEditRef.current === input) return;
    prevInputForQueueEditRef.current = input;
    if (store.getState().queueEditIndex !== null) setQueueEditIndex(null);
  }, [input, setQueueEditIndex, store]);
  useEffect(() => {
    const current = store.getState().queueEditIndex;
    if (current === null) return;
    const next = clampQueueEditIndex(current, queuedCommands.filter(isQueuedCommandEditable).length);
    if (next !== current) setQueueEditIndex(next);
  }, [queuedCommands, queueEditIndex, setQueueEditIndex, store]);

  const promptSuggestionState = useAppState(s => s.promptSuggestion);
  const speculation = useAppState(s => s.speculation);
  const speculationSessionTimeSavedMs = useAppState(s => s.speculationSessionTimeSavedMs);
  const viewingAgentTaskId = useAppState(s => s.viewingAgentTaskId);
  const viewSelectionMode = useAppState(s => s.viewSelectionMode);
  const showSpinnerTree = useAppState(s => s.expandedView === 'teammates');
  const buddyEnabled = isBuddyEnabled();
  const { companion: _companion, companionMuted } = buddyEnabled
    ? getGlobalConfig()
    : { companion: undefined, companionMuted: undefined };
  const companionFooterVisible = !!_companion && !companionMuted;
  // Brief mode: BriefSpinner/BriefIdleStatus own the 2-row footprint above
  // the input. Dropping marginTop here lets the spinner sit flush against
  // the input bar.
  const isBriefOnlyState = useAppState(s => s.isBriefOnly);
  const briefOwnsGap = feature('KAIROS') || feature('KAIROS_BRIEF') ? isBriefOnlyState && !viewingAgentTaskId : false;
  const mainLoopModel_ = useAppState(s => s.mainLoopModel);
  const mainLoopModelForSession = useAppState(s => s.mainLoopModelForSession);
  const thinkingEnabled = useAppState(s => s.thinkingEnabled);
  const isFastMode = useAppState(s => (isFastModeEnabled() ? s.fastMode : false));
  const effortValue = useAppState(s => pdSessionEffort(s));
  const ultracode = useAppState(s => s.ultracode);
  const agentNameRegistry = useAppState(s => s.agentNameRegistry);
  const transcripts = useAppState(s => s.transcripts);
  // densable Iln / d9 — viewed-task envelope backed by AppState.transcripts.
  const viewed = resolveViewedTask({
    viewingAgentTaskId,
    tasks,
    transcripts,
    mainIsBusy: isLoading,
    mainConversationId: undefined,
  });
  const viewedTeammate = viewed.isTeammate ? viewed.task : undefined;
  const viewingAgentName = viewedAgentNameForPlaceholder(viewingAgentTaskId, tasks, agentNameRegistry);
  const viewingAgentColor =
    viewedTeammate?.identity.color && AGENT_COLORS.includes(viewedTeammate.identity.color as AgentColorName)
      ? (viewedTeammate.identity.color as AgentColorName)
      : undefined;
  const inProcessTeammates = useMemo(() => getRunningTeammatesSorted(tasks), [tasks]);
  const isTeammateMode = inProcessTeammates.length > 0 || viewedTeammate !== undefined;

  const effectiveToolPermissionContext = useMemo((): ToolPermissionContext => {
    if (viewedTeammate) {
      return {
        ...toolPermissionContext,
        mode: viewedTeammate.permissionMode,
      };
    }
    return toolPermissionContext;
  }, [viewedTeammate, toolPermissionContext]);

  const isScreenReader = useContext(AccessibilityContext);
  const companionReactionState = useAppState(s => s.companionReaction);
  const companionSpeaking = buddyEnabled ? companionReactionState !== undefined : false;
  const promptInputColumns = columns - companionReservedColumns(columns, companionSpeaking);
  const textInputColumns = promptInputColumns - 3;

  // Official 2.1.323 (#2067): account for multi-row status line height so a
  // long prompt cannot push extra status line rows off screen in fullscreen.
  const statusLineText = useAppState(s => s.statusLineText);
  const extraStatusLineRows = useMemo(() => {
    if (!statusLineText) return 0;
    const lineCount = statusLineText.split('\n').length;
    return Math.max(0, lineCount - 1);
  }, [statusLineText]);
  // densable prompt box leftover: Ne minus measured above-prompt, then footer + multi-row status line.
  const promptChromeBudget = useContext(PromptChromeBudgetContext);
  const maxVisibleLines = isFullscreenEnvEnabled()
    ? Math.max(3, (promptChromeBudget ?? Math.floor(rows / 2)) - (PROMPT_FOOTER_LINES + extraStatusLineRows))
    : undefined;

  return {
    store,
    setAppState,
    messageQueue,
    columns,
    rows,
    tasks,
    teamContext,
    queuedCommands,
    setQueueEditIndex,
    promptSuggestionState,
    speculation,
    speculationSessionTimeSavedMs,
    viewingAgentTaskId,
    viewSelectionMode,
    showSpinnerTree,
    buddyEnabled,
    companionFooterVisible,
    briefOwnsGap,
    mainLoopModel_,
    mainLoopModelForSession,
    thinkingEnabled,
    isFastMode,
    effortValue,
    ultracode,
    viewedTeammate,
    viewingAgentName,
    viewingAgentColor,
    inProcessTeammates,
    isTeammateMode,
    effectiveToolPermissionContext,
    isScreenReader,
    promptInputColumns,
    textInputColumns,
    maxVisibleLines,
  };
}

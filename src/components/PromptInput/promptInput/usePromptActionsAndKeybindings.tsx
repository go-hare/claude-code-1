import { feature } from 'bun:bundle';
import { Ns, Text } from '@anthropic/ink';
import * as path from 'path';
import type * as React from 'react';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { type IDEAtMentioned, useIdeAtMentioned } from 'src/hooks/useIdeAtMentioned.js';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js';
import type { AppState } from 'src/state/AppState.js';
import type { FooterItem } from 'src/state/AppStateStore.js';
import { getCwd } from 'src/utils/cwd.js';
import {
  isQueuedCommandEditable,
  queueEditIndexAfterHistoryDown,
  queueEditIndexAfterHistoryUp,
} from 'src/utils/messageQueueManager.js';
import { isKbCohesionFixesEnabled } from 'src/utils/systemPromptArms.js';
import type { UseInputBufferResult } from '../../../hooks/useInputBuffer.js';
import { useOptionalKeybindingContext } from '../../../keybindings/KeybindingContext.js';
import { useKeybinding, useKeybindings } from '../../../keybindings/useKeybinding.js';
import type { MCPServerConnection } from '../../../services/mcp/types.js';
import { abortSpeculation } from '../../../services/PromptSuggestion/speculation.js';
import type { InProcessTeammateTaskState } from '../../../tasks/InProcessTeammateTask/types.js';
import type { ToolPermissionContext } from '../../../Tool.js';
import type { Message } from '../../../types/message.js';
import type { PromptInputMode } from '../../../types/textInputTypes.js';
import { isAgentSwarmsEnabled } from '../../../utils/agentSwarmsEnabled.js';
import { clearHeldClearedDraft, restoreCleared } from '../../../utils/clearedDraftHold.js';
import { getGlobalConfig, type PastedContent, saveGlobalConfig } from '../../../utils/config.js';
import { logForDebugging } from '../../../utils/debug.js';
import { errorMessage } from '../../../utils/errors.js';
import { getExternalEditor } from '../../../utils/editor.js';
import { isFastModeAvailable, isFastModeEnabled } from '../../../utils/fastMode.js';
import { announcePermissionModeChange } from '../../../utils/screenReaderAnnouncements.js';
import {
  applyLeftArrowGestureDecision,
  checkLeftArrowOAuthOrgConflict,
  decideLeftArrowEmptyGesture,
  LEFT_ARROW_AGAIN_NOTIFICATION_KEY,
  LEFT_ARROW_ARM_WINDOW_MS,
  LEFT_ARROW_ATTACH_HINT,
  type LeftArrowGestureState,
} from '../../../utils/leftArrowGesture.js';
import { notePromptDigitOrigin } from '../../FeedbackSurvey/useDebouncedDigitInput.js';
import { logError } from '../../../utils/log.js';
import { collectLastAssistantTextsForEditor } from '../../../utils/messages.js';
import { cyclePermissionMode, getNextPermissionMode } from '../../../utils/permissions/getNextPermissionMode.js';
import { editPromptInEditor } from '../../../utils/promptEditor.js';
import { syncTeammateMode } from '../../../utils/swarm/teamHelpers.js';
import { ConfigurableShortcutHint } from '../../ConfigurableShortcutHint.js';
import { dismissExitHintIfShowing } from '../dismissExitHintIfShowing.js';
import { FOOTER_TEMPORARY_STATUS_TIMEOUT } from '../Notifications.js';
import { noteUserEditForTruncation } from '../useMaybeTruncateInput.js';
import type {
  PromptAddNotification,
  PromptAppStore,
  PromptRemoveNotification,
  PromptSetAppState,
  PromptSubmitFn,
  StashedPrompt,
  TrackAndSetInput,
} from './types.js';

type QueuedCommand = Parameters<typeof isQueuedCommandEditable>[0];

type UsePromptActionsAndKeybindingsParams = {
  input: string;
  cursorOffset: number;
  setCursorOffset: (offset: number) => void;
  mode: PromptInputMode;
  onModeChange: (mode: PromptInputMode) => void;
  pastedContents: Record<number, PastedContent>;
  setPastedContents: React.Dispatch<React.SetStateAction<Record<number, PastedContent>>>;
  stashedPrompt: StashedPrompt | undefined;
  setStashedPrompt: (value: StashedPrompt | undefined) => void;
  messages: Message[];
  isLoading: boolean;
  mcpClients: MCPServerConnection[];
  toolPermissionContext: ToolPermissionContext;
  setToolPermissionContext: (ctx: ToolPermissionContext) => void;
  teamContext: AppState['teamContext'];
  viewedTeammate: InProcessTeammateTaskState | undefined;
  viewingAgentTaskId: string | undefined;
  queuedCommands: readonly QueuedCommand[];
  setQueueEditIndex: (index: number | null) => void;
  speculation: AppState['speculation'];
  suggestionsLength: number;
  selectFooterItem: (item: FooterItem | null) => void;
  footerItemsRef: React.MutableRefObject<FooterItem[]>;
  isModalOverlayActive: boolean;
  isSearchingHistory: boolean;
  onMessageActionsEnter?: () => void;
  onLeftArrowOnEmptyProp?: () => void;
  helpOpen: boolean;
  setHelpOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setShowModelPicker: React.Dispatch<React.SetStateAction<boolean>>;
  setShowFastModePicker: React.Dispatch<React.SetStateAction<boolean>>;
  setShowThinkingToggle: React.Dispatch<React.SetStateAction<boolean>>;
  setShowQuickOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setShowGlobalSearch: React.Dispatch<React.SetStateAction<boolean>>;
  showHistoryPicker: boolean;
  setShowHistoryPicker: React.Dispatch<React.SetStateAction<boolean>>;
  setIsExternalEditorActive: React.Dispatch<React.SetStateAction<boolean>>;
  setExitMessage: React.Dispatch<React.SetStateAction<{ show: boolean; key?: string }>>;
  setLeftArrowHintShown: React.Dispatch<React.SetStateAction<boolean>>;
  leftArrowGestureRef: React.MutableRefObject<LeftArrowGestureState>;
  leftArrowArmTimerRef: React.MutableRefObject<ReturnType<typeof setTimeout> | null>;
  liveInputRef: React.MutableRefObject<string>;
  cursorOffsetRef: React.MutableRefObject<number>;
  pastedContentsRef: React.MutableRefObject<Record<number, PastedContent>>;
  keepsFullTextRef: React.MutableRefObject<boolean>;
  store: PromptAppStore;
  setAppState: PromptSetAppState;
  addNotification: PromptAddNotification;
  removeNotification: PromptRemoveNotification;
  trackAndSetInput: TrackAndSetInput;
  onSubmit: PromptSubmitFn;
  submitOverSuggestions: () => boolean;
  onHistoryUp: () => void;
  onHistoryDown: () => boolean;
  popAllCommandsFromQueue: () => boolean;
  insertTextAtCursor: (text: string) => void;
  handleImagePaste: () => void;
  handleClearScreen: () => void;
  clearExpandPasteHint: () => void;
  pushToBuffer: UseInputBufferResult['pushToBuffer'];
  undo: UseInputBufferResult['undo'];
  canUndo: boolean;
};

export function usePromptActionsAndKeybindings({
  input,
  cursorOffset,
  setCursorOffset,
  mode,
  onModeChange,
  pastedContents,
  setPastedContents,
  stashedPrompt,
  setStashedPrompt,
  messages,
  isLoading,
  mcpClients,
  toolPermissionContext,
  setToolPermissionContext,
  teamContext,
  viewedTeammate,
  viewingAgentTaskId,
  queuedCommands,
  setQueueEditIndex,
  speculation,
  suggestionsLength,
  selectFooterItem,
  footerItemsRef,
  isModalOverlayActive,
  isSearchingHistory,
  onMessageActionsEnter,
  onLeftArrowOnEmptyProp,
  helpOpen,
  setHelpOpen,
  setShowModelPicker,
  setShowFastModePicker,
  setShowThinkingToggle,
  setShowQuickOpen,
  setShowGlobalSearch,
  showHistoryPicker,
  setShowHistoryPicker,
  setIsExternalEditorActive,
  setExitMessage,
  setLeftArrowHintShown,
  leftArrowGestureRef,
  leftArrowArmTimerRef,
  liveInputRef,
  cursorOffsetRef,
  pastedContentsRef,
  keepsFullTextRef,
  store,
  setAppState,
  addNotification,
  removeNotification,
  trackAndSetInput,
  onSubmit,
  submitOverSuggestions,
  onHistoryUp,
  onHistoryDown,
  popAllCommandsFromQueue,
  insertTextAtCursor,
  handleImagePaste,
  handleClearScreen,
  clearExpandPasteHint,
  pushToBuffer,
  undo,
  canUndo: _canUndo,
}: UsePromptActionsAndKeybindingsParams): {
  handleHistoryUp: () => void;
  handleHistoryDown: () => void;
  onLeftArrowOnEmptyMessage: ((show: boolean) => void) | undefined;
} {
  // Check if cursor is on the first line of input
  const isCursorOnFirstLine = useMemo(() => {
    const firstNewlineIndex = input.indexOf('\n');
    if (firstNewlineIndex === -1) {
      return true; // No newlines, cursor is always on first line
    }
    return cursorOffset <= firstNewlineIndex;
  }, [input, cursorOffset]);

  const isCursorOnLastLine = useMemo(() => {
    const lastNewlineIndex = input.lastIndexOf('\n');
    if (lastNewlineIndex === -1) {
      return true; // No newlines, cursor is always on last line
    }
    return cursorOffset > lastNewlineIndex;
  }, [input, cursorOffset]);

  // Track input length for stash hint
  const prevInputLengthRef = useRef(input.length);
  const peakInputLengthRef = useRef(input.length);

  // Show stash hint when user gradually clears substantial input
  useEffect(() => {
    const prevLength = prevInputLengthRef.current;
    const peakLength = peakInputLengthRef.current;
    const currentLength = input.length;
    prevInputLengthRef.current = currentLength;

    // Update peak when input grows
    if (currentLength > peakLength) {
      peakInputLengthRef.current = currentLength;
      return;
    }

    // Reset state when input is empty
    if (currentLength === 0) {
      peakInputLengthRef.current = 0;
      return;
    }

    // Detect gradual clear: peak was high, current is low, but this wasn't a single big jump
    // (rapid clears like esc-esc go from 20+ to 0 in one step)
    const clearedSubstantialInput = peakLength >= 20 && currentLength <= 5;
    const wasRapidClear = prevLength >= 20 && currentLength <= 5;

    if (clearedSubstantialInput && !wasRapidClear) {
      const config = getGlobalConfig();
      if (!config.hasUsedStash) {
        addNotification({
          key: 'stash-hint',
          jsx: (
            <Text dimColor>
              Tip: <ConfigurableShortcutHint action="chat:stash" context="Chat" fallback="ctrl+s" description="stash" />
            </Text>
          ),
          priority: 'immediate',
          timeoutMs: FOOTER_TEMPORARY_STATUS_TIMEOUT,
        });
      }
      peakInputLengthRef.current = currentLength;
    }
  }, [input.length, addNotification]);

  // Only use history navigation when there are 0 or 1 slash command suggestions.
  // Footer nav is NOT here — when a pill is selected, TextInput focus=false so
  // these never fire. The Footer keybinding context handles ↑/↓ instead.
  function handleHistoryUp() {
    if (suggestionsLength > 1) {
      return;
    }

    // Only navigate history when cursor is on the first line.
    // In multiline inputs, up arrow should move the cursor (handled by TextInput)
    // and only trigger history when at the top of the input.
    if (!isCursorOnFirstLine) {
      return;
    }

    // densable Ey: restoreCleared before queue / history when prompt empty.
    const restored = restoreCleared(liveInputRef.current);
    if (restored) {
      trackAndSetInput(restored.text, undefined, { kind: 'history' });
      setCursorOffset(restored.text.length);
      setPastedContents(restored.pastedContents);
      pastedContentsRef.current = restored.pastedContents;
      if (restored.mode !== mode) onModeChange(restored.mode);
      return;
    }

    // #109 (2.1.326): never pop/walk the main conversation's queued messages
    // into the prompt box of a viewed subagent or teammate.
    const editableCount = viewingAgentTaskId ? 0 : queuedCommands.filter(isQueuedCommandEditable).length;
    if (isKbCohesionFixesEnabled()) {
      const next = queueEditIndexAfterHistoryUp(store.getState().queueEditIndex, editableCount);
      setQueueEditIndex(next.queueEditIndex);
      if (!next.historyUp) return;
    } else if (editableCount > 0) {
      if (
        popAllCommandsFromQueue() ||
        !(queuedCommands.some(isQueuedCommandEditable) && liveInputRef.current === input)
      ) {
        return;
      }
    }

    notePromptDigitOrigin('history');
    onHistoryUp();
  }

  function handleHistoryDown() {
    if (suggestionsLength > 1) {
      return;
    }

    // Only navigate history/footer when cursor is on the last line.
    // In multiline inputs, down arrow should move the cursor (handled by TextInput)
    // and only trigger navigation when at the bottom of the input.
    if (!isCursorOnLastLine) {
      return;
    }

    if (isKbCohesionFixesEnabled() && !viewingAgentTaskId) {
      const next = queueEditIndexAfterHistoryDown(
        store.getState().queueEditIndex,
        queuedCommands.filter(isQueuedCommandEditable).length,
      );
      if (next.consumed) {
        setQueueEditIndex(next.queueEditIndex);
        return;
      }
    }

    // At bottom of history → enter footer at first visible pill
    notePromptDigitOrigin('history');
    if (onHistoryDown() && footerItemsRef.current.length > 0) {
      const first = footerItemsRef.current[0]!;
      selectFooterItem(first);
      if (first === 'tasks' && !getGlobalConfig().hasSeenTasksHint) {
        saveGlobalConfig(c => (c.hasSeenTasksHint ? c : { ...c, hasSeenTasksHint: true }));
      }
    }
  }

  // Insert the at-mentioned reference (the file and, optionally, a line range) when
  // we receive an at-mentioned notification the IDE.
  const onIdeAtMentioned = function (atMentioned: IDEAtMentioned) {
    logEvent('tengu_ext_at_mentioned', {});
    let atMentionedText: string;
    const relativePath = path.relative(getCwd(), atMentioned.filePath);
    if (atMentioned.lineStart && atMentioned.lineEnd) {
      atMentionedText =
        atMentioned.lineStart === atMentioned.lineEnd
          ? `@${relativePath}#L${atMentioned.lineStart} `
          : `@${relativePath}#L${atMentioned.lineStart}-${atMentioned.lineEnd} `;
    } else {
      atMentionedText = `@${relativePath} `;
    }
    const cursorChar = input[cursorOffset - 1] ?? ' ';
    if (!/\s/.test(cursorChar)) {
      atMentionedText = ` ${atMentionedText}`;
    }
    insertTextAtCursor(atMentionedText);
  };
  useIdeAtMentioned(mcpClients, onIdeAtMentioned);

  // Handler for chat:undo - undo last edit
  // Official 2.1.348 (#452): invoke undo() directly against live ref state
  // (without gating on stale render-time canUndo) so Ctrl+_ still works
  // immediately after closing a modal dialog.
  const handleUndo = useCallback(() => {
    const previousState = undo();
    if (previousState) {
      trackAndSetInput(previousState.text, undefined, { kind: 'undo' });
      setCursorOffset(previousState.cursorOffset);
      setPastedContents(previousState.pastedContents);
      pastedContentsRef.current = previousState.pastedContents;
    }
  }, [undo, trackAndSetInput, setCursorOffset, setPastedContents, pastedContentsRef]);

  // Handler for chat:newline - insert a newline at the cursor position
  const handleNewline = useCallback(() => {
    pushToBuffer(input, cursorOffset, pastedContents);
    const newInput = input.slice(0, cursorOffset) + '\n' + input.slice(cursorOffset);
    const nextCursor = cursorOffset + 1;
    noteUserEditForTruncation(newInput, keepsFullTextRef);
    setCursorOffset(nextCursor);
    cursorOffsetRef.current = nextCursor;
    trackAndSetInput(newInput, '\n');
  }, [
    input,
    cursorOffset,
    trackAndSetInput,
    setCursorOffset,
    pushToBuffer,
    pastedContents,
    keepsFullTextRef,
    cursorOffsetRef,
  ]);

  // Handler for chat:externalEditor - edit in $EDITOR
  const handleExternalEditor = useCallback(async () => {
    // Official 2.1.335 (#34): report missing editor instead of doing nothing.
    if (!getExternalEditor()) {
      addNotification({
        key: 'external-editor-error',
        text: 'No editor is configured. Set $EDITOR or $VISUAL.',
        color: 'warning',
        priority: 'high',
      });
      return;
    }
    logEvent('tengu_external_editor_used', {});
    setIsExternalEditorActive(true);
    // Official 2.1.337 (#327): signal terminal handoff so voice dictation stops cleanly.
    const inkInstance = Ns().get(process.stdout);
    inkInstance?.announceHandOff();

    try {
      // densable Gge(K,w,Hr): last assistant texts when externalEditorContext.
      const lastResponse = getGlobalConfig().externalEditorContext
        ? collectLastAssistantTextsForEditor(messages).messages.join('\n\n') || undefined
        : undefined;
      const result = await editPromptInEditor(input, pastedContents, lastResponse);

      if (result.error) {
        addNotification({
          key: 'external-editor-error',
          text: result.error,
          color: 'warning',
          priority: 'high',
        });
      }

      if (result.content !== null && result.content !== input) {
        // Push current state to buffer before making changes
        pushToBuffer(input, cursorOffset, pastedContents);

        trackAndSetInput(result.content);
        setCursorOffset(result.content.length);
      }
    } catch (err) {
      if (err instanceof Error) {
        logError(err);
      }
      addNotification({
        key: 'external-editor-error',
        text: `External editor failed: ${errorMessage(err)}`,
        color: 'warning',
        priority: 'high',
      });
    } finally {
      inkInstance?.resumeAfterHandOff();
      setIsExternalEditorActive(false);
    }
  }, [
    input,
    cursorOffset,
    pastedContents,
    messages,
    pushToBuffer,
    trackAndSetInput,
    setCursorOffset,
    addNotification,
    setIsExternalEditorActive,
  ]);

  // Handler for chat:stash - stash/unstash prompt
  const handleStash = useCallback(() => {
    if (input.trim() === '' && stashedPrompt !== undefined) {
      // Pop stash when input is empty
      trackAndSetInput(stashedPrompt.text);
      setCursorOffset(stashedPrompt.cursorOffset);
      setPastedContents(stashedPrompt.pastedContents);
      pastedContentsRef.current = stashedPrompt.pastedContents;
      setStashedPrompt(undefined);
    } else if (input.trim() !== '') {
      // Push to stash (save text, cursor position, and pasted contents).
      // Drop the Ctrl+C hold so empty ↑ restores this stash, not that draft.
      clearHeldClearedDraft();
      const evictedPrior = stashedPrompt !== undefined;
      setStashedPrompt({ text: input, cursorOffset, pastedContents });
      trackAndSetInput('', undefined, { kind: 'clear' });
      setCursorOffset(0);
      setPastedContents({});
      pastedContentsRef.current = {};
      if (evictedPrior) {
        addNotification({
          key: 'permission-stash-evicted',
          text: 'Previous stashed message was replaced by your current draft.',
          priority: 'low',
          timeoutMs: 4000,
        });
      }
      // Track usage for /discover and stop showing hint
      saveGlobalConfig(c => {
        if (c.hasUsedStash) return c;
        return { ...c, hasUsedStash: true };
      });
    }
  }, [
    input,
    cursorOffset,
    stashedPrompt,
    trackAndSetInput,
    setCursorOffset,
    setStashedPrompt,
    pastedContents,
    setPastedContents,
    pastedContentsRef,
  ]);

  // Handler for chat:modelPicker - toggle model picker
  const handleModelPicker = useCallback(() => {
    setShowModelPicker(prev => !prev);
    if (helpOpen) {
      setHelpOpen(false);
    }
  }, [helpOpen, setShowModelPicker, setHelpOpen]);

  // Handler for chat:fastMode - toggle fast mode picker
  const handleFastModePicker = useCallback(() => {
    setShowFastModePicker(prev => !prev);
    if (helpOpen) {
      setHelpOpen(false);
    }
  }, [helpOpen, setShowFastModePicker, setHelpOpen]);

  // Handler for chat:thinkingToggle - toggle thinking mode
  const handleThinkingToggle = useCallback(() => {
    setShowThinkingToggle(prev => !prev);
    if (helpOpen) {
      setHelpOpen(false);
    }
  }, [helpOpen, setShowThinkingToggle, setHelpOpen]);

  // Handler for chat:cycleMode - cycle through permission modes
  const handleCycleMode = useCallback(() => {
    // densable 2.1.248 #29 a9: Vr((Ci)=>Ci.show?{show:!1}:Ci)
    setExitMessage(dismissExitHintIfShowing);

    // When viewing a teammate, cycle their mode instead of the leader's
    if (isAgentSwarmsEnabled() && viewedTeammate && viewingAgentTaskId) {
      const teammateContext: ToolPermissionContext = {
        ...toolPermissionContext,
        mode: viewedTeammate.permissionMode,
      };
      // Pass undefined for teamContext (unused but kept for API compatibility)
      const nextMode = getNextPermissionMode(teammateContext, undefined);

      logEvent('tengu_mode_cycle', {
        to: nextMode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      });
      announcePermissionModeChange(viewedTeammate.permissionMode, nextMode);

      const teammateTaskId = viewingAgentTaskId;
      setAppState(prev => {
        const task = prev.tasks[teammateTaskId];
        if (!task || task.type !== 'in_process_teammate') {
          return prev;
        }
        if (task.permissionMode === nextMode) {
          return prev;
        }
        return {
          ...prev,
          tasks: {
            ...prev.tasks,
            [teammateTaskId]: {
              ...task,
              permissionMode: nextMode,
            },
          },
        };
      });

      if (helpOpen) {
        setHelpOpen(false);
      }
      return;
    }

    // Compute the next mode without triggering side effects first
    logForDebugging(`[auto-mode] handleCycleMode: currentMode=${toolPermissionContext.mode}`);
    const nextMode = getNextPermissionMode(toolPermissionContext, teamContext);

    // Call cyclePermissionMode to apply side effects (e.g. strip
    // dangerous permissions, activate classifier)
    const { context: preparedContext } = cyclePermissionMode(toolPermissionContext, teamContext);

    logEvent('tengu_mode_cycle', {
      to: nextMode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    });

    // Track when user enters plan mode
    if (nextMode === 'plan') {
      saveGlobalConfig(current => ({
        ...current,
        lastPlanModeUse: Date.now(),
      }));
    }

    // Set the mode via setAppState directly because setToolPermissionContext
    // intentionally preserves the existing mode (to prevent coordinator mode
    // corruption from workers). Then call setToolPermissionContext to trigger
    // recheck of queued permission prompts.
    setAppState(prev => ({
      ...prev,
      toolPermissionContext: {
        ...preparedContext,
        mode: nextMode,
      },
    }));
    setToolPermissionContext({
      ...preparedContext,
      mode: nextMode,
    });
    announcePermissionModeChange(toolPermissionContext.mode, nextMode);

    // If this is a teammate, update config.json so team lead sees the change
    syncTeammateMode(nextMode, teamContext?.teamName);

    // Close help tips and expand-paste hint when mode is cycled (#171)
    clearExpandPasteHint();
    if (helpOpen) {
      setHelpOpen(false);
    }
  }, [
    toolPermissionContext,
    teamContext,
    viewedTeammate,
    viewingAgentTaskId,
    setAppState,
    setToolPermissionContext,
    setExitMessage,
    helpOpen,
    setHelpOpen,
    clearExpandPasteHint,
  ]);

  // Register chat:submit handler directly in the handler registry (not via
  // useKeybindings) so that only the ChordInterceptor can invoke it for chord
  // completions (e.g., "ctrl+e s"). The default Enter binding for submit is
  // handled by TextInput directly (via onSubmit prop) and useTypeahead (for
  // autocomplete acceptance). Using useKeybindings would cause
  // stopImmediatePropagation on Enter, blocking autocomplete from seeing the key.
  //
  // Read liveInputRef.current rather than the frozen `input` prop so a chord
  // completion in the same stdin batch as typed characters submits the current
  // value, not the stale prop snapshot.
  const keybindingContext = useOptionalKeybindingContext();
  useEffect(() => {
    if (!keybindingContext || isModalOverlayActive) return;
    return keybindingContext.registerHandler({
      action: 'chat:submit',
      context: 'Chat',
      handler: () => {
        // #166 (2.1.326): allow rebound chat:submit to accept/submit from the
        // open slash command or @ file menu instead of doing nothing.
        if (submitOverSuggestions()) return;
        void onSubmit(liveInputRef.current);
      },
    });
  }, [keybindingContext, isModalOverlayActive, onSubmit, submitOverSuggestions, liveInputRef]);

  const handleQueueSubmit = useCallback(() => {
    void onSubmit(liveInputRef.current, false, { queueSubmit: true });
  }, [onSubmit, liveInputRef]);

  const handleSendNow = useCallback(() => {
    void onSubmit(liveInputRef.current, false, { sendNow: true });
  }, [onSubmit, liveInputRef]);

  // Chat context keybindings for editing shortcuts
  // Note: history:previous/history:next are NOT handled here. They are passed as
  // onHistoryUp/onHistoryDown props to TextInput, so that useTextInput's
  // upOrHistoryUp/downOrHistoryDown can try cursor movement first and only
  // fall through to history when the cursor can't move further.
  const chatHandlers = useMemo(
    () => ({
      'chat:undo': handleUndo,
      'chat:newline': handleNewline,
      'chat:clearScreen': handleClearScreen,
      'chat:externalEditor': handleExternalEditor,
      'chat:stash': handleStash,
      'chat:clearInput': handleClearScreen,
      'chat:modelPicker': handleModelPicker,
      'chat:thinkingToggle': handleThinkingToggle,
      'chat:cycleMode': handleCycleMode,
      'chat:imagePaste': handleImagePaste,
      'chat:queueSubmit': handleQueueSubmit,
      'chat:sendNow': handleSendNow,
    }),
    [
      handleUndo,
      handleNewline,
      handleClearScreen,
      handleExternalEditor,
      handleStash,
      handleModelPicker,
      handleThinkingToggle,
      handleCycleMode,
      handleImagePaste,
      handleQueueSubmit,
      handleSendNow,
    ],
  );

  useKeybindings(chatHandlers, {
    context: 'Chat',
    isActive: !isModalOverlayActive,
  });

  // Shift+↑ enters message-actions cursor. Separate isActive so ctrl+r search
  // doesn't leave stale isSearchingHistory on cursor-exit remount.
  useKeybinding('chat:messageActions', () => onMessageActionsEnter?.(), {
    context: 'Chat',
    isActive: !isModalOverlayActive && !isSearchingHistory,
  });

  // Fast mode keybinding is only active when fast mode is enabled and available
  useKeybinding('chat:fastMode', handleFastModePicker, {
    context: 'Chat',
    isActive: !isModalOverlayActive && isFastModeEnabled() && isFastModeAvailable(),
  });

  // Handle help:dismiss keybinding (ESC closes help menu)
  // This is registered separately from Chat context so it has priority over
  // CancelRequestHandler when help menu is open
  useKeybinding(
    'help:dismiss',
    () => {
      setHelpOpen(false);
    },
    { context: 'Help', isActive: helpOpen },
  );

  // Quick Open / Global Search. Hook calls are unconditional (Rules of Hooks);
  // the handler body is feature()-gated so the setState calls and component
  // references get tree-shaken in external builds.
  const quickSearchActive = feature('QUICK_SEARCH') ? !isModalOverlayActive : false;
  useKeybinding(
    'app:quickOpen',
    () => {
      if (feature('QUICK_SEARCH')) {
        setShowQuickOpen(true);
        setHelpOpen(false);
      }
    },
    { context: 'Global', isActive: quickSearchActive },
  );
  useKeybinding(
    'app:globalSearch',
    () => {
      if (feature('QUICK_SEARCH')) {
        setShowGlobalSearch(true);
        setHelpOpen(false);
      }
    },
    { context: 'Global', isActive: quickSearchActive },
  );

  // Official 2.1.337 (#359): block Ctrl+R prompt history search behind an open
  // slash-command screen / modal overlay (especially while Claude is working
  // outside fullscreen), and auto-close an open history picker if an overlay opens.
  useEffect(() => {
    if (isModalOverlayActive && showHistoryPicker) {
      setShowHistoryPicker(false);
    }
  }, [isModalOverlayActive, showHistoryPicker, setShowHistoryPicker]);

  useKeybinding(
    'history:search',
    () => {
      if (feature('HISTORY_PICKER')) {
        if (isModalOverlayActive) return;
        setShowHistoryPicker(true);
        setHelpOpen(false);
      }
    },
    {
      context: 'Global',
      isActive: feature('HISTORY_PICKER') ? !isModalOverlayActive && !showHistoryPicker : false,
    },
  );

  // Handle Ctrl+C to abort speculation when idle (not loading)
  // CancelRequestHandler only handles Ctrl+C during active tasks
  useKeybinding(
    'app:interrupt',
    () => {
      abortSpeculation(setAppState);
    },
    {
      context: 'Global',
      isActive: !isLoading && speculation.status === 'active',
    },
  );

  // Official 2.1.337 (#399 & #393): `←` opens agent view on first press after
  // emptying prompt or navigating history, and refuses when CLAUDE_CODE_OAUTH_TOKEN
  // belongs to a different organization than the saved /login account.
  const onLeftArrowOnEmptyMessage =
    process.env.CLAUDE_BG_BACKEND === 'daemon'
      ? undefined
      : onLeftArrowOnEmptyProp
        ? (show: boolean) => {
            if (!show) {
              setLeftArrowHintShown(false);
              removeNotification(LEFT_ARROW_AGAIN_NOTIFICATION_KEY);
              if (leftArrowArmTimerRef.current) {
                clearTimeout(leftArrowArmTimerRef.current);
                leftArrowArmTimerRef.current = null;
              }
              return;
            }
            const oauthConflict = checkLeftArrowOAuthOrgConflict();
            if (oauthConflict !== null) {
              addNotification({
                key: LEFT_ARROW_AGAIN_NOTIFICATION_KEY,
                text: oauthConflict,
                color: 'error',
                priority: 'immediate',
                timeoutMs: 6000,
              });
              return;
            }
            const now = Date.now();
            const decision = decideLeftArrowEmptyGesture(
              leftArrowGestureRef.current,
              now,
              true, // soloKeypress — empty + offset 0 path only reaches here
            );
            applyLeftArrowGestureDecision(leftArrowGestureRef.current, decision, now);
            switch (decision) {
              case 'fire': {
                setLeftArrowHintShown(false);
                removeNotification(LEFT_ARROW_AGAIN_NOTIFICATION_KEY);
                if (leftArrowArmTimerRef.current) {
                  clearTimeout(leftArrowArmTimerRef.current);
                  leftArrowArmTimerRef.current = null;
                }
                onLeftArrowOnEmptyProp();
                break;
              }
              case 'absorb':
                // densable: double-tap absorb — no-op
                break;
              case 'attach-arm': {
                setLeftArrowHintShown(true);
                addNotification({
                  key: LEFT_ARROW_AGAIN_NOTIFICATION_KEY,
                  text: LEFT_ARROW_ATTACH_HINT,
                  priority: 'immediate',
                  timeoutMs: LEFT_ARROW_ARM_WINDOW_MS,
                });
                logEvent('tengu_left_arrow_blocked', {
                  reason: 'attach-quiet-hint' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                });
                break;
              }
              case 'attach-absorb':
                logEvent('tengu_left_arrow_blocked', {
                  reason: 'attach-quiet' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                });
                break;
              case 'reject':
                logEvent('tengu_left_arrow_blocked', {
                  reason: 'not-solo' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                });
                break;
            }
          }
        : undefined;

  return {
    handleHistoryUp,
    handleHistoryDown,
    onLeftArrowOnEmptyMessage,
  };
}

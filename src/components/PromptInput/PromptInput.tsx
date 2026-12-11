import { feature } from 'bun:bundle';
import { Box, type ClickEvent, Cursor, Text, useApp } from '@anthropic/ink';
import * as React from 'react';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useNotifications } from 'src/context/notifications.js';
import type { FooterItem } from 'src/state/AppStateStore.js';
import { useIsModalOverlayActive } from '../../context/overlayContext.js';
import {
  usePromptOverlayAnchorRef,
  usePromptOverlayDialog,
  useSetPromptOverlayDialog,
} from '../../context/promptOverlayContext.js';
import { createOnBgDetach } from '../../daemon/rendezvousServer.js';
import { useHasBlockingOpenDialogs } from '../../dialog/DialogStoreContext.js';
import { renumberHistoryEntryPastes } from '../../history.js';
import { useHistorySearch } from '../../hooks/useHistorySearch.js';
import { useInputBuffer } from '../../hooks/useInputBuffer.js';
import { useMainLoopModel } from '../../hooks/useMainLoopModel.js';
import { usePromptSuggestion } from '../../hooks/usePromptSuggestion.js';
import { useTasksV2 } from '../../hooks/useTasksV2.js';
import type { BaseTextInputProps } from '../../types/textInputTypes.js';
import { isAgentSwarmsEnabled } from '../../utils/agentSwarmsEnabled.js';
import { clearHeldClearedDraft, holdCleared } from '../../utils/clearedDraftHold.js';
import { isFastModeAvailable, isFastModeCooldown, isFastModeEnabled } from '../../utils/fastMode.js';
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js';
import { BridgeDialog } from '../BridgeDialog.js';
import { DockWidthContext } from '../FullscreenLayout.js';
import { GlobalSearchDialog } from '../GlobalSearchDialog.js';
import { HistorySearchDialog } from '../HistorySearchDialog.js';
import { PluginPromptHintSite } from '../PluginRasterPanes.js';
import { QuickOpenDialog } from '../QuickOpenDialog.js';
import TextInput from '../TextInput.js';
import { BackgroundTasksDialog } from '../tasks/BackgroundTasksDialog.js';
import { TeamsDialog } from '../teams/TeamsDialog.js';
import VimTextInput from '../VimTextInput.js';
import { getModeFromInput, getValueFromInput } from './inputModes.js';
import { Notifications, PinnedNotifications } from './Notifications.js';
import PromptInputFooter from './PromptInputFooter.js';
import { PromptInputQueuedCommands } from './PromptInputQueuedCommands.js';
import { computePromptViewportOverflow } from './promptInput/helpers.js';
import { ExternalEditorBanner, PromptInputBoxFrame } from './promptInput/PromptInputChrome.js';
import type { PromptInputProps, PromptSubmitFn, SuggestionsState } from './promptInput/types.js';
import { usePromptActionsAndKeybindings } from './promptInput/usePromptActionsAndKeybindings.js';
import { usePromptDraftCore } from './promptInput/usePromptDraftCore.js';
import { usePromptFooterKeybindings, usePromptFooterNav } from './promptInput/usePromptFooterNav.js';
import { usePromptHighlights } from './promptInput/usePromptHighlights.js';
import { usePromptInputHistory, usePromptTypeahead } from './promptInput/usePromptHistoryAndTypeahead.js';
import { usePromptPasteAndTruncation } from './promptInput/usePromptPasteAndTruncation.js';
import { usePromptPickersAndNotifications } from './promptInput/usePromptPickersAndNotifications.js';
import { usePromptRawInput } from './promptInput/usePromptRawInput.js';
import { usePromptSessionContext } from './promptInput/usePromptSessionContext.js';
import { usePromptSubmit } from './promptInput/usePromptSubmit.js';
import { usePromptInputPlaceholder } from './usePromptInputPlaceholder.js';
import { getPluginPlaceholderSite } from '../markdownCodeBlockSiteRegistry.js';
import { hasMatchingFunctionHook } from '../../utils/plugins/functionHooksModules.js';
import { getSessionId } from '../../bootstrap/state.js';
import { useShowFastIconHint } from './useShowFastIconHint.js';
import { hideSessionTitleFromTasks, useSwarmBanner } from './useSwarmBanner.js';
import { isVimModeEnabled } from './utils.js';

export {
  buildBorderText,
  formatUltracodeTag,
  SwarmBannerBorder,
  ULTRACODE_SHIMMER_HEX,
  ULTRACODE_SHIMMER_INTERVAL_MS,
} from './promptInput/borderAndTags.js';
export {
  applyPluginAutocompleteReplacement,
  computePromptViewportOverflow,
  formatIdeSelectionLeadingPill,
  inlinePasteVariants,
  mapPluginAutocompleteSuggestions,
  matchesWithCombiningMarks,
} from './promptInput/helpers.js';

function PromptInput({
  debug,
  ideSelection,
  abortController,
  onRestoreIdeSelection,
  onDismissIdeSelection,
  toolPermissionContext,
  setToolPermissionContext,
  apiKeyStatus,
  commands,
  agents,
  isLoading,
  verbose,
  messages,
  onAutoUpdaterResult,
  autoUpdaterResult,
  draftController,
  input: inputProp,
  onInputChange,
  mode,
  onModeChange,
  stashedPrompt,
  setStashedPrompt,
  submitCount,
  onShowMessageSelector,
  onMessageActionsEnter,
  mcpClients,
  pastedContents,
  setPastedContents,
  vimMode,
  setVimMode,
  showBashesDialog,
  setShowBashesDialog,
  onExit,
  getToolUseContext,
  onSubmit: onSubmitProp,
  onAgentSubmit,
  nextStepHint,
  isSearchingHistory,
  setIsSearchingHistory,
  onDismissSideQuestion,
  isSideQuestionVisible,
  helpOpen,
  setHelpOpen,
  hasSuppressedDialogs,
  isDialogParked = false,
  isLocalJSXCommandActive = false,
  onLeftArrowOnEmpty: onLeftArrowOnEmptyProp,
  takePendingPastes,
  insertTextRef,
  voiceInterimRange,
}: PromptInputProps): React.ReactNode {
  const mainLoopModel = useMainLoopModel();
  // Gold XE.onBgDetach — per PromptInput mount (#s on the instance, not process-global).
  const onBgDetach = useMemo(() => (process.env.CLAUDE_BG_BACKEND === 'daemon' ? createOnBgDetach() : undefined), []);
  // densable single-host: Host blocking open keeps draft mounted without stealing
  // keys from DialogHost Select — except when parked behind a draft (isDialogParked).
  const hostBlocksKeys = useHasBlockingOpenDialogs() && !isDialogParked;
  const isModalOverlayActive = useIsModalOverlayActive() || isLocalJSXCommandActive || hostBlocksKeys;
  const { dispatchPasteEvent } = useApp();
  const inputTakesFocus = !isModalOverlayActive && !isSearchingHistory && !helpOpen && !isSideQuestionVisible;
  useEffect(() => {
    if (!inputTakesFocus || !takePendingPastes || !dispatchPasteEvent) return;
    for (const pending of takePendingPastes()) {
      dispatchPasteEvent(pending);
    }
  }, [inputTakesFocus, takePendingPastes, dispatchPasteEvent]);

  const [isAutoUpdating, setIsAutoUpdating] = useState(false);
  const [exitMessage, setExitMessage] = useState<{ show: boolean; key?: string }>({ show: false });
  const [showTeamsDialog, setShowTeamsDialog] = useState(false);
  const [showBridgeDialog, setShowBridgeDialog] = useState(false);
  const [pluginSuppressesHint, setPluginSuppressesHint] = useState(false);
  const [pluginPromptHintTail, setPluginPromptHintTail] = useState('');
  const [isPasting, setIsPasting] = useState(false);
  const [isExternalEditorActive, setIsExternalEditorActive] = useState(false);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showQuickOpen, setShowQuickOpen] = useState(false);
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);
  const [showHistoryPicker, setShowHistoryPicker] = useState(false);
  const [showFastModePicker, setShowFastModePicker] = useState(false);
  const [showThinkingToggle, setShowThinkingToggle] = useState(false);

  const draft = usePromptDraftCore({
    draftController,
    inputProp,
    onInputChange,
    onModeChange,
    pastedContents,
    vimMode,
    setVimMode,
    insertTextRef,
  });
  const { input, cursorOffset, setCursorOffset, liveInputRef, cursorOffsetRef, pastedContentsRef, trackAndSetInput } =
    draft;

  const session = usePromptSessionContext({
    input,
    isLoading,
    toolPermissionContext,
  });

  const onSubmitRef = useRef<PromptSubmitFn>(async () => {});
  const {
    historyQuery,
    setHistoryQuery,
    historyMatch,
    historyFailedMatch,
    handleKeyDown: historyKeyDown,
  } = useHistorySearch(
    entry => {
      // densable f6e (#27) already applied by useHistorySearch accept/execute;
      // Dual-write before same-tick onSubmit — parent prop has not re-rendered yet.
      setPastedContents(entry.pastedContents);
      pastedContentsRef.current = entry.pastedContents;
      void onSubmitRef.current(entry.display);
    },
    input,
    trackAndSetInput,
    setCursorOffset,
    cursorOffset,
    onModeChange,
    mode,
    isSearchingHistory,
    setIsSearchingHistory,
    setPastedContents,
    pastedContents,
  );

  const footerItemsRef = useRef<FooterItem[]>([]);
  const { addNotification, removeNotification } = useNotifications();
  const dismissStashHint = useCallback(() => {
    removeNotification('stash-hint');
  }, [removeNotification]);

  const { pushToBuffer, undo, canUndo, clearBuffer } = useInputBuffer({
    maxBufferSize: 50,
    debounceMs: 1000,
  });

  const {
    suggestion: promptSuggestion,
    markAccepted,
    logOutcomeAtSubmission,
    markShown,
  } = usePromptSuggestion({
    inputValue: input,
    isAssistantResponding: isLoading,
  });

  const { combinedHighlights, cursorAtImageChip } = usePromptHighlights({
    input,
    cursorOffset,
    setCursorOffset,
    mode,
    isModalOverlayActive,
    commands,
    teamContext: session.teamContext,
    isSearchingHistory,
    historyMatch,
    historyFailedMatch,
    historyQuery,
    voiceInterimRange,
    store: session.store,
    addNotification,
    removeNotification,
  });

  const paste = usePromptPasteAndTruncation({
    input,
    mode,
    rows: session.rows,
    isLoading,
    messages,
    pastedContents,
    setPastedContents,
    pastedContentsRef,
    liveInputRef,
    cursorOffsetRef,
    keepsFullTextRef: draft.keepsFullTextRef,
    vimEnabled: draft.vimEnabled,
    vimMode,
    vimModeRef: draft.vimModeRef,
    onModeChange,
    onModeChangeRef: draft.onModeChangeRef,
    maxVisibleLines: session.maxVisibleLines,
    trackAndSetInput,
    setCursorOffset,
    pushToBuffer,
    setAppState: session.setAppState,
    setHelpOpen,
    addNotification,
  });

  const defaultPlaceholder = usePromptInputPlaceholder({
    input,
    submitCount,
    hasMessages: messages.length > 0,
    viewingAgentName: session.viewingAgentName,
    nextStepHint,
  });

  const inputHistory = usePromptInputHistory({
    input,
    cursorOffset,
    setCursorOffset,
    mode,
    onModeChange,
    pastedContents,
    setPastedContents,
    pastedContentsRef,
    keepsFullTextRef: draft.keepsFullTextRef,
    isSearchingHistory,
    trackAndSetInput,
    pushToBuffer,
    dismissStashHint,
    setAppState: session.setAppState,
    setHelpOpen,
  });

  const [suggestionsState, setSuggestionsStateRaw] = useState<SuggestionsState>({
    suggestions: [],
    selectedSuggestion: -1,
    commandArgumentHint: undefined,
  });
  const setSuggestionsState = useCallback(
    (updater: SuggestionsState | ((prev: SuggestionsState) => SuggestionsState)) => {
      setSuggestionsStateRaw(prev => (typeof updater === 'function' ? updater(prev) : updater));
    },
    [],
  );

  const { popAllCommandsFromQueue, onSubmit } = usePromptSubmit({
    mode,
    onModeChange,
    onRestoreIdeSelection,
    onSubmitProp,
    onAgentSubmit,
    queuedCommands: session.queuedCommands,
    messageQueue: session.messageQueue,
    setQueueEditIndex: session.setQueueEditIndex,
    promptSuggestionState: session.promptSuggestionState,
    speculation: session.speculation,
    speculationSessionTimeSavedMs: session.speculationSessionTimeSavedMs,
    teamContext: session.teamContext,
    suggestionsState,
    store: session.store,
    setAppState: session.setAppState,
    addNotification,
    removeNotification,
    trackAndSetInput,
    setCursorOffset,
    setPastedContents,
    liveInputRef,
    cursorOffsetRef,
    pastedContentsRef,
    removedPastedContentsRef: paste.removedPastedContentsRef,
    removedPastedContentsOrderRef: paste.removedPastedContentsOrderRef,
    footerItemsRef,
    clearBuffer,
    resetHistory: inputHistory.resetHistory,
    markAccepted,
    logOutcomeAtSubmission,
    clearExpandPasteHint: paste.clearExpandPasteHint,
  });
  onSubmitRef.current = onSubmit;

  const typeahead = usePromptTypeahead({
    commands,
    agents,
    input,
    cursorOffset,
    setCursorOffset,
    mode,
    onModeChange,
    isSearchingHistory,
    historyIndex: inputHistory.historyIndex,
    historyKeyDown,
    viewingAgentTaskId: session.viewingAgentTaskId,
    suggestionsState,
    setSuggestionsState,
    promptSuggestion,
    promptSuggestionState: session.promptSuggestionState,
    markAccepted,
    markShown,
    trackAndSetInput,
    onSubmit,
    pushToBuffer,
    setAppState: session.setAppState,
    liveInputRef,
    cursorOffsetRef,
    pastedContentsRef,
    keepsFullTextRef: draft.keepsFullTextRef,
    lastNonEmptyEscAtRef: draft.lastNonEmptyEscAtRef,
  });

  const footerNav = usePromptFooterNav({
    columns: session.columns,
    tasks: session.tasks,
    teamContext: session.teamContext,
    viewingAgentTaskId: session.viewingAgentTaskId,
    viewSelectionMode: session.viewSelectionMode,
    showSpinnerTree: session.showSpinnerTree,
    buddyEnabled: session.buddyEnabled,
    companionFooterVisible: session.companionFooterVisible,
    briefOwnsGap: session.briefOwnsGap,
    inProcessTeammates: session.inProcessTeammates,
    isTeammateMode: session.isTeammateMode,
    helpOpen,
    suggestions: typeahead.suggestions,
    isPasting,
    isModalOverlayActive,
    input,
    cursorOffset,
    setCursorOffset,
    onChange: inputHistory.onChange,
    onSubmit,
    setAppState: session.setAppState,
    setShowBashesDialog,
    setShowTeamsDialog,
    setShowBridgeDialog,
    footerItemsRef,
  });

  // Mount-time Ink listener registration order MUST match HEAD:
  // Chat -> Help -> Global (usePromptActionsAndKeybindings) -> Footer (usePromptFooterKeybindings) -> raw useInput (usePromptRawInput).
  const actions = usePromptActionsAndKeybindings({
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
    teamContext: session.teamContext,
    viewedTeammate: session.viewedTeammate,
    viewingAgentTaskId: session.viewingAgentTaskId,
    queuedCommands: session.queuedCommands,
    setQueueEditIndex: session.setQueueEditIndex,
    speculation: session.speculation,
    suggestionsLength: typeahead.suggestions.length,
    selectFooterItem: footerNav.selectFooterItem,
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
    setLeftArrowHintShown: draft.setLeftArrowHintShown,
    leftArrowGestureRef: draft.leftArrowGestureRef,
    leftArrowArmTimerRef: draft.leftArrowArmTimerRef,
    liveInputRef,
    cursorOffsetRef,
    pastedContentsRef,
    keepsFullTextRef: draft.keepsFullTextRef,
    store: session.store,
    setAppState: session.setAppState,
    addNotification,
    removeNotification,
    trackAndSetInput,
    onSubmit,
    submitOverSuggestions: typeahead.submitOverSuggestions,
    onHistoryUp: inputHistory.onHistoryUp,
    onHistoryDown: inputHistory.onHistoryDown,
    popAllCommandsFromQueue,
    insertTextAtCursor: paste.insertTextAtCursor,
    handleImagePaste: paste.handleImagePaste,
    handleClearScreen: draft.handleClearScreen,
    clearExpandPasteHint: paste.clearExpandPasteHint,
    pushToBuffer,
    undo,
    canUndo,
  });

  usePromptFooterKeybindings(footerNav.footerKeybindings);

  usePromptRawInput({
    input,
    cursorOffset,
    setCursorOffset,
    mode,
    onModeChange,
    messages,
    isLoading,
    viewingAgentTaskId: session.viewingAgentTaskId,
    queuedCommands: session.queuedCommands,
    setQueueEditIndex: session.setQueueEditIndex,
    speculation: session.speculation,
    footerItemSelected: footerNav.footerItemSelected,
    isModalOverlayActive,
    isSearchingHistory,
    isSideQuestionVisible,
    onDismissSideQuestion,
    onShowMessageSelector,
    helpOpen,
    setHelpOpen,
    showBashesDialog,
    showTeamsDialog,
    showBridgeDialog,
    showModelPicker,
    showFastModePicker,
    showThinkingToggle,
    showQuickOpen,
    showGlobalSearch,
    showHistoryPicker,
    liveInputRef,
    cursorOffsetRef,
    lastNonEmptyEscAtRef: draft.lastNonEmptyEscAtRef,
    store: session.store,
    setAppState: session.setAppState,
    addNotification,
    onChange: inputHistory.onChange,
    popAllCommandsFromQueue,
  });

  const tasksV2 = useTasksV2();
  const hideSessionTitle = hideSessionTitleFromTasks(tasksV2);
  const swarmBanner = useSwarmBanner({ hideSessionTitle });

  const fastModeCooldown = isFastModeEnabled() ? isFastModeCooldown() : false;
  const showFastIcon = isFastModeEnabled() ? session.isFastMode && (isFastModeAvailable() || fastModeCooldown) : false;
  const showFastIconHint = useShowFastIconHint(showFastIcon ?? false);

  const pickers = usePromptPickersAndNotifications({
    briefOwnsGap: session.briefOwnsGap,
    viewingAgentTaskId: session.viewingAgentTaskId,
    mainLoopModel,
    mainLoopModel_: session.mainLoopModel_,
    mainLoopModelForSession: session.mainLoopModelForSession,
    effortValue: session.effortValue,
    ultracode: session.ultracode,
    isFastMode: session.isFastMode,
    thinkingEnabled: session.thinkingEnabled,
    messages,
    isScreenReader: session.isScreenReader,
    ideSelection,
    onDismissIdeSelection,
    mcpClients,
    showModelPicker,
    setShowModelPicker,
    showFastModePicker,
    setShowFastModePicker,
    showThinkingToggle,
    setShowThinkingToggle,
    store: session.store,
    setAppState: session.setAppState,
    addNotification,
    removeNotification,
  });

  const handleInputClick = useCallback(
    (e: ClickEvent) => {
      if (isSearchingHistory) return;
      session.setAppState(prev =>
        prev.footerSelection === null ? prev : { ...prev, footerSelection: null, idleTeammatesExpanded: false },
      );
      if (!input) return;
      const c = Cursor.fromText(
        pickers.leadingPillText + input,
        session.textInputColumns,
        pickers.leadingPillText.length + cursorOffset,
      );
      const viewportStart = c.getViewportStartLine(session.maxVisibleLines);
      const offset = c.measuredText.getOffsetFromPosition({
        line: e.localRow + viewportStart,
        column: e.localCol,
      });
      setCursorOffset(Math.max(0, offset - pickers.leadingPillText.length));
    },
    [
      input,
      pickers.leadingPillText,
      session.textInputColumns,
      isSearchingHistory,
      cursorOffset,
      session.maxVisibleLines,
      session.setAppState,
      setCursorOffset,
    ],
  );

  const handleOpenTasksDialog = useCallback(
    (taskId?: string) => setShowBashesDialog(taskId ?? true),
    [setShowBashesDialog],
  );

  const hasPlaceholderHook = hasMatchingFunctionHook('ui.render', {
    surface: 'terminal',
    component: 'Placeholder',
  });
  const [pluginPlaceholder, setPluginPlaceholder] = useState<{
    active: boolean;
    text: string | null;
  }>({ active: false, text: null });
  const handlePluginPlaceholder = useCallback((text: string | null) => {
    setPluginPlaceholder({ active: true, text });
  }, []);
  useEffect(() => {
    if (!hasPlaceholderHook) {
      setPluginPlaceholder(prev => (prev.active ? { active: false, text: null } : prev));
    }
  }, [hasPlaceholderHook]);
  const resolvedDefaultPlaceholder =
    hasPlaceholderHook && pluginPlaceholder.active ? (pluginPlaceholder.text ?? undefined) : defaultPlaceholder;
  const placeholder =
    typeahead.showPromptSuggestion && promptSuggestion ? promptSuggestion : resolvedDefaultPlaceholder;
  const isInputWrapped = useMemo(() => input.includes('\n'), [input]);

  // Portal dialog to DialogOverlay in fullscreen so it escapes the bottom
  // slot's overflowY:hidden clip (same pattern as SuggestionsOverlay).
  // Must be called before early returns below to satisfy rules-of-hooks.
  useSetPromptOverlayDialog(null);
  const dockWidth = useContext(DockWidthContext);
  const overlayDialog = usePromptOverlayDialog();
  const promptOverlayAnchorRef = usePromptOverlayAnchorRef();

  // TextInput/useTextInput submits via its own liveValueRef, which only syncs from
  // the value prop. Always read liveInputRef so same-tick paste + Enter works.
  const onTextInputSubmit = useCallback(
    (_value: string) => {
      void onSubmit(liveInputRef.current);
    },
    [onSubmit, liveInputRef],
  );

  // #284 (2.1.326): in fullscreen mode, show hidden line counts on prompt borders.
  // Hoisted above all early returns so opening any picker/editor never violates Rules of Hooks.
  const { linesAbove, linesBelow } = useMemo(
    () =>
      computePromptViewportOverflow(
        pickers.leadingPillText + input,
        session.textInputColumns,
        pickers.leadingPillText.length + cursorOffset,
        session.maxVisibleLines,
      ),
    [pickers.leadingPillText, input, session.textInputColumns, cursorOffset, session.maxVisibleLines],
  );

  const { footerItemSelected, selectFooterItem } = footerNav;

  const handleFooterPaste = useCallback(
    (event: { text: string; defaultPrevented?: boolean; preventDefault: () => void }) => {
      if (!footerItemSelected || event.defaultPrevented) return;
      if (event.text === '') return;
      event.preventDefault();
      selectFooterItem(null);
      paste.onTextPaste(event.text);
    },
    [footerItemSelected, selectFooterItem, paste.onTextPaste],
  );

  if (showBashesDialog) {
    return (
      <BackgroundTasksDialog
        onDone={() => setShowBashesDialog(false)}
        toolUseContext={getToolUseContext(messages, [], new AbortController(), mainLoopModel)}
        initialDetailTaskId={typeof showBashesDialog === 'string' ? showBashesDialog : undefined}
      />
    );
  }

  if (isAgentSwarmsEnabled() && showTeamsDialog) {
    return (
      <TeamsDialog
        initialTeams={footerNav.cachedTeams}
        onDone={() => {
          setShowTeamsDialog(false);
        }}
      />
    );
  }

  if (feature('QUICK_SEARCH')) {
    const insertWithSpacing = (text: string) => {
      const cursorChar = input[cursorOffset - 1] ?? ' ';
      paste.insertTextAtCursor(/\s/.test(cursorChar) ? text : ` ${text}`);
    };
    if (showQuickOpen) {
      return <QuickOpenDialog onDone={() => setShowQuickOpen(false)} onInsert={insertWithSpacing} />;
    }
    if (showGlobalSearch) {
      return <GlobalSearchDialog onDone={() => setShowGlobalSearch(false)} onInsert={insertWithSpacing} />;
    }
  }

  if (feature('HISTORY_PICKER')) {
    if (showHistoryPicker) {
      return (
        <HistorySearchDialog
          initialQuery={input}
          onSelect={entry => {
            // densable f6e (#27): renumber recalled paste placeholders on accept
            const renumbered = renumberHistoryEntryPastes({
              display: entry.display,
              pastedContents: entry.pastedContents,
            });
            const entryMode = getModeFromInput(renumbered.display);
            const value = getValueFromInput(renumbered.display);
            onModeChange(entryMode);
            trackAndSetInput(value, undefined, { kind: 'history' });
            setPastedContents(renumbered.pastedContents);
            pastedContentsRef.current = renumbered.pastedContents;
            setCursorOffset(value.length);
            setShowHistoryPicker(false);
          }}
          onCancel={() => setShowHistoryPicker(false)}
        />
      );
    }
  }

  if (pickers.modelPickerElement) {
    return pickers.modelPickerElement;
  }

  if (pickers.fastModePickerElement) {
    return pickers.fastModePickerElement;
  }

  if (pickers.thinkingToggleElement) {
    return pickers.thinkingToggleElement;
  }

  if (showBridgeDialog) {
    return (
      <BridgeDialog
        onDone={() => {
          setShowBridgeDialog(false);
          footerNav.selectFooterItem(null);
        }}
      />
    );
  }

  if (isExternalEditorActive) {
    return (
      <ExternalEditorBanner
        isScreenReader={session.isScreenReader}
        mode={mode}
        promptInputColumns={session.promptInputColumns}
      />
    );
  }

  const baseProps: BaseTextInputProps = {
    multiline: true,
    onKeyDownBefore: typeahead.onKeyDownBefore,
    onSubmit: onTextInputSubmit,
    onChange: inputHistory.onChange,
    // Share dual-write refs with useTextInput so paste insert + next keystroke
    // (and Enter) rebuild from the post-paste buffer, not the stale value prop.
    liveValueRef: liveInputRef,
    liveOffsetRef: cursorOffsetRef,
    value: historyMatch
      ? getValueFromInput(typeof historyMatch === 'string' ? historyMatch : historyMatch.display)
      : input,
    onHistoryUp: actions.handleHistoryUp,
    onHistoryDown: actions.handleHistoryDown,
    onHistoryReset: inputHistory.resetHistory,
    onHoldCleared: () => {
      // #167 (2.1.326): record clear time so held Esc does not roll into Rewind.
      draft.lastNonEmptyEscAtRef.current = Date.now();
      // densable: hold only the live line (index 0) or a history row the user edited.
      if (inputHistory.historyIndex !== 0 && !inputHistory.historyEdited) return;
      holdCleared({
        text: liveInputRef.current,
        mode,
        // #41 (2.1.326): clone map so subsequent state pruning cannot mutate held pastes.
        pastedContents: { ...pastedContentsRef.current },
      });
    },
    onClearInput: () => {
      clearHeldClearedDraft();
    },
    onLeftArrowOnEmpty: onBgDetach ?? onLeftArrowOnEmptyProp,
    onLeftArrowOnEmptyMessage: actions.onLeftArrowOnEmptyMessage,
    placeholder,
    onExit,
    onExitMessage: (show, key) => setExitMessage({ show, key }),
    // Official 2.1.328 #601: disable image paste interception in `!` bash mode
    // so pasting an image file path stays plain text instead of an attachment.
    onImagePaste: mode === 'bash' ? undefined : paste.onImagePaste,
    columns: session.textInputColumns,
    maxVisibleLines: session.maxVisibleLines,
    disableCursorMovementForUpDownKeys: typeahead.suggestions.length > 0 || !!footerNav.footerItemSelected,
    disableEscapeDoublePress: typeahead.suggestions.length > 0,
    cursorOffset,
    onChangeCursorOffset: setCursorOffset,
    onPaste: paste.onTextPaste,
    onIsPastingChange: setIsPasting,
    focus: !isSearchingHistory && !isModalOverlayActive && !footerNav.footerItemSelected,
    showCursor: !footerNav.footerItemSelected && !isSearchingHistory && !cursorAtImageChip,
    argumentHint: typeahead.commandArgumentHint,
    onUndo: canUndo
      ? () => {
          const previousState = undo();
          if (previousState) {
            trackAndSetInput(previousState.text, undefined, { kind: 'undo' });
            setCursorOffset(previousState.cursorOffset);
            setPastedContents(previousState.pastedContents);
            pastedContentsRef.current = previousState.pastedContents;
          }
        }
      : undefined,
    highlights: combinedHighlights,
    inlineGhostText: typeahead.inlineGhostText,
    inputFilter: paste.lazySpaceInputFilter,
  };

  const getInputMode = () => mode;
  const textInputElement = isVimModeEnabled() ? (
    <VimTextInput
      {...baseProps}
      allowPrintableKeybindings
      leadingPill={pickers.leadingPill}
      getInputMode={getInputMode}
      initialMode={vimMode}
      onModeChange={draft.setVimModeAndStore}
    />
  ) : (
    <TextInput {...baseProps} allowPrintableKeybindings leadingPill={pickers.leadingPill} getInputMode={getInputMode} />
  );

  const hasStash = stashedPrompt !== undefined;
  const aboveNotificationWidth = dockWidth > 0 ? Math.max(0, session.promptInputColumns - dockWidth) : '100%';

  return (
    <Box
      ref={promptOverlayAnchorRef}
      flexDirection="column"
      marginTop={(feature('KAIROS') || feature('KAIROS_BRIEF')) && session.briefOwnsGap ? 0 : 1}
      onPaste={footerItemSelected ? handleFooterPaste : undefined}
    >
      {hasPlaceholderHook
        ? (() => {
            const PlaceholderSite = getPluginPlaceholderSite();
            return PlaceholderSite ? (
              <PlaceholderSite
                sessionId={getSessionId()}
                defaultText={defaultPlaceholder ?? null}
                onPlaceholder={handlePluginPlaceholder}
              />
            ) : null;
          })()
        : null}
      {!isFullscreenEnvEnabled() && (
        <PromptInputQueuedCommands abortController={abortController} mcpClients={mcpClients} />
      )}
      {hasSuppressedDialogs && (
        <Box marginTop={1} marginLeft={2}>
          <Text dimColor>
            Waiting for your answer — send, clear, or stash (ctrl+s) your unsent message. Your unsent message will still
            be there after you answer.
          </Text>
        </Box>
      )}
      <PromptInputBoxFrame
        swarmBanner={swarmBanner}
        isScreenReader={session.isScreenReader}
        hostBlocksKeys={hostBlocksKeys}
        mode={mode}
        isLoading={isLoading}
        viewingAgentName={session.viewingAgentName}
        viewingAgentColor={session.viewingAgentColor}
        promptInputColumns={session.promptInputColumns}
        linesAbove={linesAbove}
        linesBelow={linesBelow}
        historyIndex={inputHistory.historyIndex}
        historyTotal={inputHistory.historyTotal}
        historyEdited={inputHistory.historyEdited}
        showFastIcon={showFastIcon ?? false}
        showFastIconHint={showFastIconHint}
        fastModeCooldown={fastModeCooldown}
        ultracodeActive={pickers.ultracodeActive}
        ultracodeShimmerIdx={pickers.ultracodeShimmerIdx}
        steppedEffortTag={pickers.steppedEffortTag}
        handleInputClick={handleInputClick}
        textInputElement={textInputElement}
      />
      <PinnedNotifications />
      <PromptInputFooter
        apiKeyStatus={apiKeyStatus}
        debug={debug}
        exitMessage={exitMessage}
        vimMode={isVimModeEnabled() ? vimMode : undefined}
        mode={mode}
        autoUpdaterResult={autoUpdaterResult}
        isAutoUpdating={isAutoUpdating}
        verbose={verbose}
        onAutoUpdaterResult={onAutoUpdaterResult}
        onChangeIsUpdating={setIsAutoUpdating}
        suggestions={typeahead.suggestions}
        selectedSuggestion={typeahead.selectedSuggestion}
        maxColumnWidth={typeahead.maxColumnWidth}
        hoveredSuggestionId={typeahead.hoveredSuggestionId}
        onHoverSuggestion={typeahead.setHoveredSuggestionId}
        onSelectSuggestion={typeahead.handleSelectSuggestion}
        toolPermissionContext={session.effectiveToolPermissionContext}
        helpOpen={helpOpen}
        suppressHint={input.length > 0 || pluginSuppressesHint}
        isLoading={isLoading}
        tasksSelected={footerNav.tasksSelected}
        teamsSelected={footerNav.teamsSelected}
        bridgeSelected={footerNav.bridgeSelected}
        tmuxSelected={footerNav.tmuxSelected}
        teammateFooterIndex={footerNav.teammateFooterIndex}
        ideSelection={pickers.activeIdeSelection}
        mcpClients={mcpClients}
        isPasting={isPasting}
        showExpandPasteHint={paste.showExpandPasteHint}
        isInputWrapped={isInputWrapped}
        hasStash={hasStash}
        messages={messages}
        isSearching={isSearchingHistory}
        historyQuery={historyQuery}
        setHistoryQuery={setHistoryQuery}
        historyFailedMatch={historyFailedMatch}
        onOpenTasksDialog={isFullscreenEnvEnabled() ? handleOpenTasksDialog : undefined}
        leftArrowAgain={draft.leftArrowHintShown}
        promptHintTail={pluginPromptHintTail}
      />
      <PluginPromptHintSite
        isDraft={input.length > 0}
        isWorking={isLoading}
        isInteractive={
          typeahead.suggestions.length > 0 || helpOpen || isSearchingHistory || exitMessage.show || isPasting
        }
        onSuppressDefaultHint={setPluginSuppressesHint}
        onTail={setPluginPromptHintTail}
      />
      {isFullscreenEnvEnabled() ? (
        // densable X1 — absolute 1-row slot in the gap above the prompt border.
        // Kept mounted at height 0 while slash suggestions or overlay dialogs
        // are open so AutoUpdater does not re-fire its initial check (PR#22413).
        <Box
          position="absolute"
          marginTop={(feature('KAIROS') || feature('KAIROS_BRIEF')) && session.briefOwnsGap ? -2 : -1}
          height={typeahead.suggestions.length === 0 && !overlayDialog ? 1 : 0}
          width={aboveNotificationWidth}
          paddingX={2}
          flexDirection="column"
          justifyContent="flex-end"
          overflow="hidden"
        >
          <Notifications
            apiKeyStatus={apiKeyStatus}
            autoUpdaterResult={autoUpdaterResult}
            debug={debug}
            isAutoUpdating={isAutoUpdating}
            verbose={verbose}
            messages={messages}
            onAutoUpdaterResult={onAutoUpdaterResult}
            onChangeIsUpdating={setIsAutoUpdating}
            ideSelection={pickers.activeIdeSelection}
            mcpClients={mcpClients}
            isInputWrapped={isInputWrapped}
            hasStash={hasStash}
          />
        </Box>
      ) : null}
    </Box>
  );
}

export default React.memo(PromptInput);

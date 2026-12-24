import { KeyboardEvent } from '@anthropic/ink';
import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { logEvent } from 'src/services/analytics/index.js';
import type { AppState } from 'src/state/AppState.js';
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js';
import type { Command } from '../../../commands.js';
import { type HistoryMode, useArrowKeyHistory } from '../../../hooks/useArrowKeyHistory.js';
import type { UseInputBufferResult } from '../../../hooks/useInputBuffer.js';
import { useTypeahead } from '../../../hooks/useTypeahead.js';
import { abortPromptSuggestion, logSuggestionSuppressed } from '../../../services/PromptSuggestion/promptSuggestion.js';
import { abortSpeculation } from '../../../services/PromptSuggestion/speculation.js';
import type { InlineGhostText, PromptInputMode } from '../../../types/textInputTypes.js';
import type { PastedContent } from '../../../utils/config.js';
import { hasMatchingFunctionHook, runPromptAutocomplete } from '../../../utils/plugins/functionHooksModules.js';
import { getModeFromInput, getValueFromInput } from '../inputModes.js';
import type { SuggestionItem } from '../PromptInputFooterSuggestions.js';
import { noteUserEditForTruncation } from '../useMaybeTruncateInput.js';
import {
  applyPluginAutocompleteReplacement,
  getPluginAutocompleteMetadata,
  mapPluginAutocompleteSuggestions,
  PROMPT_AUTOCOMPLETE_DEBOUNCE_MS,
} from './helpers.js';
import type { PromptSetAppState, PromptSubmitFn, SuggestionsState, TrackAndSetInput } from './types.js';

type UsePromptInputHistoryParams = {
  input: string;
  cursorOffset: number;
  setCursorOffset: (offset: number) => void;
  mode: PromptInputMode;
  onModeChange: (mode: PromptInputMode) => void;
  pastedContents: Record<number, PastedContent>;
  setPastedContents: React.Dispatch<React.SetStateAction<Record<number, PastedContent>>>;
  pastedContentsRef: React.MutableRefObject<Record<number, PastedContent>>;
  keepsFullTextRef: React.MutableRefObject<boolean>;
  isSearchingHistory: boolean;
  trackAndSetInput: TrackAndSetInput;
  pushToBuffer: UseInputBufferResult['pushToBuffer'];
  dismissStashHint: () => void;
  setAppState: PromptSetAppState;
  setHelpOpen: React.Dispatch<React.SetStateAction<boolean>>;
};

export function usePromptInputHistory({
  input,
  cursorOffset,
  setCursorOffset,
  mode,
  onModeChange,
  pastedContents,
  setPastedContents,
  pastedContentsRef,
  keepsFullTextRef,
  isSearchingHistory,
  trackAndSetInput,
  pushToBuffer,
  dismissStashHint,
  setAppState,
  setHelpOpen,
}: UsePromptInputHistoryParams): {
  onChange: (value: string) => void;
  resetHistory: () => void;
  onHistoryUp: () => void;
  onHistoryDown: () => boolean;
  historyIndex: number;
  historyTotal: number | null;
  historyEdited: boolean;
} {
  const applyInputChange = useCallback(
    (value: string, options?: { isKeystroke?: boolean }) => {
      if (value === '?') {
        logEvent('tengu_help_toggled', {});
        setHelpOpen(v => !v);
        return;
      }
      setHelpOpen(false);

      // Dismiss stash hint when user makes any input change
      dismissStashHint();

      // Cancel any pending prompt suggestion and speculation when user types
      abortPromptSuggestion();
      abortSpeculation(setAppState);

      const isKeystroke = options?.isKeystroke !== false;
      // Official 2.1.348 (#452): non-keystroke changes (e.g. history pick)
      // create an immediate discrete undo boundary.
      const undoOpts = !isKeystroke ? { immediate: true } : undefined;

      // Check if this is a single character insertion at the start
      const isSingleCharInsertion = value.length === input.length + 1;
      const insertedAtStart = cursorOffset === 0;
      const nextMode = getModeFromInput(value);

      if (mode === 'prompt' && insertedAtStart && nextMode !== 'prompt') {
        setAppState(prev => (prev.footerSelection === null ? prev : { ...prev, footerSelection: null }));
        if (isSingleCharInsertion) {
          onModeChange(nextMode);
          return;
        }
        // Multi-char insertion into empty input (e.g. tab-accepting "! gcloud auth login")
        if (input.length === 0) {
          onModeChange(nextMode);
          const valueWithoutMode = getValueFromInput(value).replaceAll('\t', '    ');
          pushToBuffer(input, cursorOffset, pastedContents, { immediate: true });
          if (isKeystroke) {
            noteUserEditForTruncation(valueWithoutMode, keepsFullTextRef);
          }
          trackAndSetInput(valueWithoutMode);
          setCursorOffset(valueWithoutMode.length);
          return;
        }
      }

      const processedValue = value.replaceAll('\t', '    ');

      // Push current state to buffer before making changes
      if (input !== processedValue) {
        pushToBuffer(input, cursorOffset, pastedContents, undoOpts);
      }

      // Deselect footer items when user types
      setAppState(prev => (prev.footerSelection === null ? prev : { ...prev, footerSelection: null }));

      // Official 2.1.328 (`OX.setValueTyped` @582526..583550): mark keepsFullText
      // synchronously BEFORE useMaybeTruncateInput runs so typing char #10,001
      // never collapses the prompt mid-typing.
      if (isKeystroke) {
        noteUserEditForTruncation(processedValue, keepsFullTextRef);
      }

      trackAndSetInput(processedValue, undefined, { kind: 'composer' });
    },
    [
      trackAndSetInput,
      onModeChange,
      mode,
      input,
      cursorOffset,
      pushToBuffer,
      pastedContents,
      dismissStashHint,
      setAppState,
      setHelpOpen,
      setCursorOffset,
      keepsFullTextRef,
    ],
  );

  const onChange = useCallback(
    (value: string) => {
      applyInputChange(value, { isKeystroke: true });
    },
    [applyInputChange],
  );

  const { resetHistory, onHistoryUp, onHistoryDown, dismissSearchHint, historyIndex, historyTotal, historyEdited } =
    useArrowKeyHistory(
      (value: string, historyMode: HistoryMode, historyPasted: Record<number, PastedContent>) => {
        // Official 2.1.328 (`wM` @999400): history recall is not a typed keystroke,
        // so restored >10k prompts still truncate via useMaybeTruncateInput.
        // Official 2.1.348 (#452): non-keystroke applyInputChange creates an immediate undo boundary.
        applyInputChange(value, { isKeystroke: false });
        onModeChange(historyMode);
        setPastedContents(historyPasted);
        // Keep dual-write in lockstep so Enter before parent re-render keeps images.
        pastedContentsRef.current = historyPasted;
      },
      input,
      pastedContents,
      setCursorOffset,
      mode,
    );

  // Dismiss search hint when user starts searching
  useEffect(() => {
    if (isSearchingHistory) {
      dismissSearchHint();
    }
  }, [isSearchingHistory, dismissSearchHint]);

  return {
    onChange,
    resetHistory,
    onHistoryUp,
    onHistoryDown,
    historyIndex,
    historyTotal,
    historyEdited,
  };
}

type UsePromptTypeaheadParams = {
  commands: Command[];
  agents: AgentDefinition[];
  input: string;
  cursorOffset: number;
  setCursorOffset: (offset: number) => void;
  mode: PromptInputMode;
  onModeChange: (mode: PromptInputMode) => void;
  isSearchingHistory: boolean;
  historyIndex: number;
  historyKeyDown: (event: KeyboardEvent) => void;
  viewingAgentTaskId: string | undefined;
  suggestionsState: SuggestionsState;
  setSuggestionsState: (updater: SuggestionsState | ((prev: SuggestionsState) => SuggestionsState)) => void;
  promptSuggestion: string | null;
  promptSuggestionState: AppState['promptSuggestion'];
  markAccepted: () => void;
  markShown: () => void;
  trackAndSetInput: TrackAndSetInput;
  onSubmit: PromptSubmitFn;
  pushToBuffer: UseInputBufferResult['pushToBuffer'];
  setAppState: PromptSetAppState;
  liveInputRef: React.MutableRefObject<string>;
  cursorOffsetRef: React.MutableRefObject<number>;
  pastedContentsRef: React.MutableRefObject<Record<number, PastedContent>>;
  keepsFullTextRef: React.MutableRefObject<boolean>;
  lastNonEmptyEscAtRef: React.MutableRefObject<number>;
};

export function usePromptTypeahead({
  commands,
  agents,
  input,
  cursorOffset,
  setCursorOffset,
  mode,
  onModeChange,
  isSearchingHistory,
  historyIndex,
  historyKeyDown,
  viewingAgentTaskId,
  suggestionsState,
  setSuggestionsState,
  promptSuggestion,
  promptSuggestionState,
  markAccepted,
  markShown,
  trackAndSetInput,
  onSubmit,
  pushToBuffer,
  setAppState,
  liveInputRef,
  cursorOffsetRef,
  pastedContentsRef,
  keepsFullTextRef,
  lastNonEmptyEscAtRef,
}: UsePromptTypeaheadParams): {
  suggestions: SuggestionItem[];
  selectedSuggestion: number;
  commandArgumentHint: string | undefined;
  inlineGhostText: InlineGhostText | undefined;
  maxColumnWidth: number | undefined;
  submitOverSuggestions: () => boolean;
  showPromptSuggestion: boolean;
  hoveredSuggestionId: string | null;
  setHoveredSuggestionId: React.Dispatch<React.SetStateAction<string | null>>;
  handleSelectSuggestion: (index: number, id: string) => void;
  onKeyDownBefore: (event: KeyboardEvent) => void;
} {
  // Official 2.1.292 (#196): debounced prompt.autocomplete function hook dispatch.
  const [pluginAutocompleteSuggestions, setPluginAutocompleteSuggestions] = useState<SuggestionItem[]>([]);
  useEffect(() => {
    if (
      mode !== 'prompt' ||
      isSearchingHistory ||
      historyIndex > 0 ||
      input.length === 0 ||
      // Official 2.1.333 (#318): pass `{ text, cursor }` into matcher check so
      // non-matching `prompt.autocomplete` hooks don't slow down typing.
      !hasMatchingFunctionHook('prompt.autocomplete', { text: input, cursor: cursorOffset })
    ) {
      setPluginAutocompleteSuggestions(prev => (prev.length === 0 ? prev : []));
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void runPromptAutocomplete({ text: input, cursor: cursorOffset }, controller.signal)
        .then(res => {
          if (controller.signal.aborted) return;
          setPluginAutocompleteSuggestions(
            res.suggestions.length > 0 ? mapPluginAutocompleteSuggestions(res.suggestions, res.start) : [],
          );
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setPluginAutocompleteSuggestions(prev => (prev.length === 0 ? prev : []));
          }
        });
    }, PROMPT_AUTOCOMPLETE_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [input, cursorOffset, mode, isSearchingHistory, historyIndex]);

  // Official 2.1.348 (#452): record a discrete undo boundary before typeahead
  // completion replaces text so Ctrl+_ undoes only the completion.
  const handleTypeaheadInputChange = useCallback<TrackAndSetInput>(
    (value, delta, source) => {
      if (value !== liveInputRef.current) {
        pushToBuffer(liveInputRef.current, cursorOffsetRef.current, pastedContentsRef.current, { immediate: true });
      }
      trackAndSetInput(value, delta, source);
    },
    [liveInputRef, cursorOffsetRef, pastedContentsRef, pushToBuffer, trackAndSetInput],
  );

  const {
    suggestions: typeaheadSuggestions,
    selectedSuggestion,
    commandArgumentHint,
    inlineGhostText,
    maxColumnWidth,
    handleKeyDown: typeaheadKeyDown,
    submitOverSuggestions,
  } = useTypeahead({
    commands,
    onInputChange: handleTypeaheadInputChange,
    onSubmit,
    setCursorOffset,
    input,
    cursorOffset,
    mode,
    agents,
    setSuggestionsState,
    suggestionsState,
    suppressSuggestions: isSearchingHistory || historyIndex > 0,
    markAccepted,
    onModeChange,
  });
  const suggestions = useMemo(
    () =>
      pluginAutocompleteSuggestions.length > 0
        ? [...typeaheadSuggestions, ...pluginAutocompleteSuggestions]
        : typeaheadSuggestions,
    [typeaheadSuggestions, pluginAutocompleteSuggestions],
  );

  // Track if prompt suggestion should be shown (computed later with terminal width).
  // Hidden in teammate view — suggestion is leader-context only.
  const showPromptSuggestion = Boolean(
    mode === 'prompt' && suggestions.length === 0 && promptSuggestion && !viewingAgentTaskId,
  );
  const shouldSuppressSuggestionForTiming = Boolean(
    promptSuggestionState.text && !promptSuggestion && promptSuggestionState.shownAt === 0 && !viewingAgentTaskId,
  );
  const promptSuggestionUnshown = promptSuggestionState.shownAt === 0;
  useEffect(() => {
    if (showPromptSuggestion && promptSuggestionUnshown) {
      markShown();
    }
  }, [showPromptSuggestion, promptSuggestionUnshown, promptSuggestionState.text, markShown]);

  // If suggestion was generated but can't be shown due to timing, log suppression.
  // Exclude teammate view: markShown() is gated above, so shownAt stays 0 there —
  // but that's not a timing failure, the suggestion is valid when returning to leader.
  useEffect(() => {
    if (!shouldSuppressSuggestionForTiming || !promptSuggestionState.text) {
      return;
    }
    logSuggestionSuppressed('timing', promptSuggestionState.text);
    setAppState(prev => {
      if (!prev.promptSuggestion.text || prev.promptSuggestion.shownAt !== 0) {
        return prev;
      }
      return {
        ...prev,
        promptSuggestion: {
          text: null,
          promptId: null,
          shownAt: 0,
          acceptedAt: 0,
          generationRequestId: null,
        },
      };
    });
  }, [shouldSuppressSuggestionForTiming, promptSuggestionState.text, setAppState]);

  const [hoveredSuggestionId, setHoveredSuggestionId] = useState<string | null>(null);
  const pendingClickSuggestionIndexRef = useRef<number | null>(null);
  const fireSuggestionReturnKey = useCallback(() => {
    typeaheadKeyDown(
      new KeyboardEvent({
        kind: 'key',
        name: 'return',
        sequence: '\r',
        raw: '\r',
        ctrl: false,
        meta: false,
        shift: false,
        option: false,
        fn: false,
        super: false,
      }),
    );
  }, [typeaheadKeyDown]);
  useEffect(() => {
    const pending = pendingClickSuggestionIndexRef.current;
    if (pending === null || selectedSuggestion !== pending) return;
    pendingClickSuggestionIndexRef.current = null;
    fireSuggestionReturnKey();
  }, [selectedSuggestion, fireSuggestionReturnKey]);
  const acceptPluginAutocompleteItem = useCallback(
    (item: SuggestionItem | undefined): boolean => {
      const meta = getPluginAutocompleteMetadata(item);
      if (!meta) return false;
      const next = applyPluginAutocompleteReplacement(
        { text: liveInputRef.current, cursor: cursorOffsetRef.current },
        meta.autocompleteText,
        meta.start,
      );
      noteUserEditForTruncation(next.text, keepsFullTextRef);
      setPluginAutocompleteSuggestions([]);
      setSuggestionsState(prev => (prev.selectedSuggestion === -1 ? prev : { ...prev, selectedSuggestion: -1 }));
      trackAndSetInput(next.text, undefined, { kind: 'composer' });
      cursorOffsetRef.current = next.cursor;
      setCursorOffset(next.cursor);
      return true;
    },
    [liveInputRef, cursorOffsetRef, keepsFullTextRef, trackAndSetInput, setCursorOffset, setSuggestionsState],
  );

  const handleSelectSuggestion = useCallback(
    (index: number, _id: string) => {
      setHoveredSuggestionId(null);
      if (acceptPluginAutocompleteItem(suggestions[index])) {
        return;
      }
      if (index === selectedSuggestion) {
        fireSuggestionReturnKey();
        return;
      }
      pendingClickSuggestionIndexRef.current = index;
      setSuggestionsState(prev => ({ ...prev, selectedSuggestion: index }));
    },
    [selectedSuggestion, fireSuggestionReturnKey, setSuggestionsState, acceptPluginAutocompleteItem, suggestions],
  );

  // densable UI(Bt): vo(history) then $F(typeahead); short-circuit on prevent/stopImmediate.
  const onKeyDownBefore = React.useCallback(
    (event: KeyboardEvent) => {
      // #167 (2.1.326): remember Esc pressed while input was non-empty so
      // holding Esc to clear text does not immediately trigger Rewind.
      if ((event.name === 'escape' || event.key === 'escape') && liveInputRef.current !== '') {
        lastNonEmptyEscAtRef.current = Date.now();
      }
      // #145 (2.1.326): commit an immediate undo snapshot before line/word
      // kill shortcuts so Ctrl+_ restores words typed right before deletion.
      const isKillShortcut =
        (event.ctrl && (event.key === 'k' || event.key === 'u' || event.key === 'w')) ||
        (event.meta && !event.ctrl && event.key === 'd') ||
        ((event.name === 'backspace' || event.key === 'backspace') && (event.meta || event.ctrl)) ||
        ((event.name === 'delete' || event.key === 'delete') && event.meta);
      if (isKillShortcut && liveInputRef.current !== '') {
        pushToBuffer(liveInputRef.current, cursorOffsetRef.current, pastedContentsRef.current, {
          immediate: true,
        });
      }
      historyKeyDown(event);
      if (event.defaultPrevented || event.didStopImmediatePropagation()) return;
      // Official 2.1.328 (`chunk@319736883 @603686`): accept/navigate merged
      // prompt.autocomplete plugin suggestions via Tab, Enter, Up/Down, Escape.
      if (pluginAutocompleteSuggestions.length > 0) {
        const isPlainKey = !event.ctrl && !event.meta && !event.shift;
        if (event.name === 'escape' && typeaheadSuggestions.length === 0) {
          setPluginAutocompleteSuggestions([]);
          setSuggestionsState(prev => (prev.selectedSuggestion === -1 ? prev : { ...prev, selectedSuggestion: -1 }));
          event.preventDefault();
          return;
        }
        if (event.name === 'tab' && isPlainKey) {
          const target =
            selectedSuggestion >= 0
              ? suggestions[selectedSuggestion]
              : typeaheadSuggestions.length === 0
                ? pluginAutocompleteSuggestions[0]
                : undefined;
          if (acceptPluginAutocompleteItem(target)) {
            event.preventDefault();
            return;
          }
        }
        if (event.name === 'return' && isPlainKey && selectedSuggestion >= 0) {
          if (acceptPluginAutocompleteItem(suggestions[selectedSuggestion])) {
            event.preventDefault();
            return;
          }
        }
        const isNavDown = event.name === 'down' || (event.ctrl && event.key === 'n');
        const isNavUp = event.name === 'up' || (event.ctrl && event.key === 'p');
        if (isNavDown || isNavUp) {
          const total = suggestions.length;
          if (total > 0) {
            setSuggestionsState(prev => {
              const cur = prev.selectedSuggestion;
              const next = isNavDown ? (cur < 0 || cur >= total - 1 ? 0 : cur + 1) : cur <= 0 ? total - 1 : cur - 1;
              return { ...prev, selectedSuggestion: next };
            });
            event.preventDefault();
            return;
          }
        }
      }
      typeaheadKeyDown(event);
    },
    [
      liveInputRef,
      cursorOffsetRef,
      pastedContentsRef,
      lastNonEmptyEscAtRef,
      historyKeyDown,
      typeaheadKeyDown,
      pushToBuffer,
      pluginAutocompleteSuggestions,
      typeaheadSuggestions.length,
      suggestions,
      selectedSuggestion,
      acceptPluginAutocompleteItem,
      setSuggestionsState,
    ],
  );

  return {
    suggestions,
    selectedSuggestion,
    commandArgumentHint,
    inlineGhostText,
    maxColumnWidth,
    submitOverSuggestions,
    showPromptSuggestion,
    hoveredSuggestionId,
    setHoveredSuggestionId,
    handleSelectSuggestion,
    onKeyDownBefore,
  };
}

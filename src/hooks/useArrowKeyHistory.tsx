import { useCallback, useRef, useState } from 'react';
import { onSessionSwitch } from '../bootstrap/state.js';
import { getModeFromInput } from 'src/components/PromptInput/inputModes.js';
import { useNotifications } from 'src/context/notifications.js';
import { ConfigurableShortcutHint } from '../components/ConfigurableShortcutHint.js';
import { FOOTER_TEMPORARY_STATUS_TIMEOUT } from '../components/PromptInput/Notifications.js';
import { countHistoryForProject, getHistory, renumberHistoryEntryPastes } from '../history.js';
import { Text } from '@anthropic/ink';
import type { PromptInputMode } from '../types/textInputTypes.js';
import type { HistoryEntry, PastedContent } from '../utils/config.js';
import { getBootstrapSession, RootSessionSlot } from '../utils/sessionRoot.js';

export type HistoryMode = PromptInputMode;

/**
 * densable Gie — prompt-border History chip while arrow-browsing.
 * index===0 or edited → hide; total still loading → "History"; else N/M.
 */
export function formatHistoryBorderLabel(
  historyIndex: number,
  historyTotal: number | null,
  historyEdited: boolean,
): string | undefined {
  if (historyIndex === 0 || historyEdited) return undefined;
  if (historyTotal === null) return 'History';
  return `History ${Math.max(1, historyTotal - historyIndex + 1)}/${historyTotal}`;
}

// Load history entries in chunks to reduce disk reads on rapid keypresses
const HISTORY_CHUNK_SIZE = 10;

// Shared state per root session for batching concurrent load requests into a single disk read
// Mode filter is included to ensure we don't mix filtered and unfiltered caches
type ArrowKeyHistoryLoadState = {
  pendingLoad: Promise<HistoryEntry[]> | null;
  pendingLoadTarget: number;
  pendingLoadModeFilter: HistoryMode | undefined;
};

const historyLoadStateBySession = new RootSessionSlot<ArrowKeyHistoryLoadState>(() => ({
  pendingLoad: null,
  pendingLoadTarget: 0,
  pendingLoadModeFilter: undefined,
}));

function getHistoryLoadState(): ArrowKeyHistoryLoadState {
  return historyLoadStateBySession.of(getBootstrapSession());
}

async function loadHistoryEntries(minCount: number, modeFilter?: HistoryMode): Promise<HistoryEntry[]> {
  const state = getHistoryLoadState();
  // Round up to next chunk to avoid repeated small reads
  const target = Math.ceil(minCount / HISTORY_CHUNK_SIZE) * HISTORY_CHUNK_SIZE;

  // If a load is already pending with the same mode filter and will satisfy our needs, wait for it
  if (state.pendingLoad && state.pendingLoadTarget >= target && state.pendingLoadModeFilter === modeFilter) {
    return state.pendingLoad;
  }

  // If a load is pending but won't satisfy our needs or has different filter, we need to wait for it
  // to complete first, then start a new one (can't interrupt an ongoing read)
  if (state.pendingLoad) {
    await state.pendingLoad;
  }

  // Start a new load
  state.pendingLoadTarget = target;
  state.pendingLoadModeFilter = modeFilter;
  const loadPromise = (async () => {
    const entries: HistoryEntry[] = [];
    let loaded = 0;
    for await (const entry of getHistory({ withClearedDrafts: true })) {
      // If mode filter is specified, only include entries that match the mode
      if (modeFilter) {
        const entryMode = getModeFromInput(entry.display);
        if (entryMode !== modeFilter) {
          continue;
        }
      }
      entries.push(entry);
      loaded++;
      if (loaded >= state.pendingLoadTarget) break;
    }
    return entries;
  })();
  state.pendingLoad = loadPromise;

  try {
    return await loadPromise;
  } finally {
    if (state.pendingLoad === loadPromise) {
      state.pendingLoad = null;
      state.pendingLoadTarget = 0;
      state.pendingLoadModeFilter = undefined;
    }
  }
}

type ArrowHistoryPersistedBrowseState = {
  historyIndex: number;
  lastShownHistoryEntry: (HistoryEntry & { mode?: HistoryMode }) | undefined;
  initialModeFilter: HistoryMode | undefined;
  lastRecalledValue: string | null;
};

/**
 * Official 2.1.348 (#453): persist active arrow-history browse state (including
 * the user's half-written draft saved on first ↑) per root session so opening a
 * dialog or Ctrl+O (which unmounts PromptInput) never discards the draft.
 */
const arrowHistoryBrowseStateBySession = new RootSessionSlot<ArrowHistoryPersistedBrowseState>(() => ({
  historyIndex: 0,
  lastShownHistoryEntry: undefined,
  initialModeFilter: undefined,
  lastRecalledValue: null,
}));

export function getArrowHistoryBrowseState(): ArrowHistoryPersistedBrowseState {
  return arrowHistoryBrowseStateBySession.of(getBootstrapSession());
}

export function resetArrowHistoryBrowseState(): void {
  const s = getArrowHistoryBrowseState();
  s.historyIndex = 0;
  s.lastShownHistoryEntry = undefined;
  s.initialModeFilter = undefined;
  s.lastRecalledValue = null;
}

onSessionSwitch(
  () => {
    resetArrowHistoryBrowseState();
  },
  { scope: 'global' },
);

export function useArrowKeyHistory(
  onSetInput: (value: string, mode: HistoryMode, pastedContents: Record<number, PastedContent>) => void,
  currentInput: string,
  pastedContents: Record<number, PastedContent>,
  setCursorOffset?: (offset: number) => void,
  currentMode?: HistoryMode,
): {
  historyIndex: number;
  historyTotal: number | null;
  historyEdited: boolean;
  setHistoryIndex: (index: number) => void;
  onHistoryUp: () => void;
  onHistoryDown: () => boolean;
  resetHistory: () => void;
  dismissSearchHint: () => void;
} {
  const persistedBrowseState = getArrowHistoryBrowseState();
  const [historyIndex, setHistoryIndexState] = useState(() => persistedBrowseState.historyIndex);
  const [historyTotal, setHistoryTotal] = useState<number | null>(null);
  const [lastShownHistoryEntry, setLastShownHistoryEntryState] = useState<
    (HistoryEntry & { mode?: HistoryMode }) | undefined
  >(() => persistedBrowseState.lastShownHistoryEntry);
  const setHistoryIndex = useCallback((index: number): void => {
    getArrowHistoryBrowseState().historyIndex = index;
    setHistoryIndexState(index);
  }, []);
  const setLastShownHistoryEntry = useCallback((entry: (HistoryEntry & { mode?: HistoryMode }) | undefined): void => {
    getArrowHistoryBrowseState().lastShownHistoryEntry = entry;
    setLastShownHistoryEntryState(entry);
  }, []);
  const hasShownSearchHintRef = useRef(false);
  const { addNotification, removeNotification } = useNotifications();

  // Cache loaded history entries
  const historyCache = useRef<HistoryEntry[]>([]);
  // Track which mode filter the cache was loaded with
  const historyCacheModeFilter = useRef<HistoryMode | undefined>(undefined);

  // Synchronous tracker for history index to avoid stale closure issues
  // React state updates are async, so rapid keypresses can see stale values
  const historyIndexRef = useRef(persistedBrowseState.historyIndex);
  // Generation bumped on resetHistory so stale async loads cannot apply after reset
  const resetGenRef = useRef(0);

  // Track the mode filter that was active when history navigation started
  // This is set on the first arrow press and stays fixed until reset
  const initialModeFilterRef = useRef<HistoryMode | undefined>(persistedBrowseState.initialModeFilter);
  // densable Kt — last recalled input; he!==Kt → historyEdited hides Gie.
  const lastRecalledValueRef = useRef<string | null>(persistedBrowseState.lastRecalledValue);
  const historyCountGenRef = useRef(0);

  // Refs to track current input values for draft preservation
  // These ensure we capture the draft with the latest values, not stale closure values
  const currentInputRef = useRef(currentInput);
  const pastedContentsRef = useRef(pastedContents);
  const currentModeRef = useRef(currentMode);

  // Keep refs in sync with props (synchronous update on each render)
  currentInputRef.current = currentInput;
  pastedContentsRef.current = pastedContents;
  currentModeRef.current = currentMode;

  const setInputWithCursor = useCallback(
    (value: string, mode: HistoryMode, contents: Record<number, PastedContent>, cursorToStart = false): void => {
      // densable ro: tab-normalize then Kt = last recalled/set value.
      const normalized = value.replaceAll('\t', '    ');
      lastRecalledValueRef.current = normalized;
      getArrowHistoryBrowseState().lastRecalledValue = normalized;
      onSetInput(normalized, mode, contents);
      setCursorOffset?.(cursorToStart ? 0 : normalized.length);
    },
    [onSetInput, setCursorOffset],
  );

  const updateInput = useCallback(
    (input: HistoryEntry | undefined, cursorToStart = false): void => {
      if (!input || !input.display) return;

      // densable f6e (#27): renumber recalled paste ids before accepting into input
      const renumbered = renumberHistoryEntryPastes({
        display: input.display,
        pastedContents: input.pastedContents ?? {},
      });
      const mode = getModeFromInput(renumbered.display);
      const value = mode === 'bash' ? renumbered.display.slice(1) : renumbered.display;

      setInputWithCursor(value, mode, renumbered.pastedContents, cursorToStart);
    },
    [setInputWithCursor],
  );

  const showSearchHint = useCallback((): void => {
    addNotification({
      key: 'search-history-hint',
      jsx: (
        <Text dimColor>
          <ConfigurableShortcutHint
            action="history:search"
            context="Global"
            fallback="ctrl+r"
            description="search history"
          />
        </Text>
      ),
      priority: 'immediate',
      timeoutMs: FOOTER_TEMPORARY_STATUS_TIMEOUT,
    });
  }, [addNotification]);

  const onHistoryUp = useCallback((): void => {
    // Capture and increment synchronously to handle rapid keypresses
    const targetIndex = historyIndexRef.current;
    historyIndexRef.current++;

    const inputAtPress = currentInputRef.current;
    const pastedContentsAtPress = pastedContentsRef.current;
    const modeAtPress = currentModeRef.current;

    if (targetIndex === 0) {
      initialModeFilterRef.current = modeAtPress === 'bash' ? modeAtPress : undefined;
      getArrowHistoryBrowseState().initialModeFilter = initialModeFilterRef.current;

      // Save draft synchronously using refs for the latest values
      // This ensures we capture the draft before any async operations or re-renders
      const hasInput = inputAtPress.trim() !== '';
      setLastShownHistoryEntry(
        hasInput
          ? {
              display: inputAtPress,
              pastedContents: pastedContentsAtPress,
              mode: modeAtPress,
            }
          : undefined,
      );

      const gen = ++historyCountGenRef.current;
      const countFilter = initialModeFilterRef.current;
      setHistoryTotal(null);
      // densable _Fo(Fo?(un)=>o_(un)===Fo:void 0)
      void countHistoryForProject(countFilter ? display => getModeFromInput(display) === countFilter : undefined).then(
        n => {
          if (historyCountGenRef.current !== gen) return;
          setHistoryTotal(n);
        },
      );
    }

    const modeFilter = initialModeFilterRef.current;
    const resetGenAtPress = resetGenRef.current;

    // If mode filter changed, invalidate cache synchronously BEFORE the async load
    // without clobbering historyIndexRef.current (which already holds targetIndex + 1).
    if (historyCacheModeFilter.current !== modeFilter) {
      historyCache.current = [];
      historyCacheModeFilter.current = modeFilter;
    }

    void (async () => {
      const neededCount = targetIndex + 1; // How many entries we need

      // Load more entries if needed
      if (historyCache.current.length < neededCount) {
        // Batches concurrent requests - rapid keypresses share a single disk read
        const entries = await loadHistoryEntries(neededCount, modeFilter);
        if (resetGenRef.current !== resetGenAtPress || historyCacheModeFilter.current !== modeFilter) {
          return;
        }
        // Only update cache if we loaded more than currently cached
        // (handles race condition where multiple loads complete out of order)
        if (entries.length > historyCache.current.length) {
          historyCache.current = entries;
        }
      }

      if (resetGenRef.current !== resetGenAtPress || historyCacheModeFilter.current !== modeFilter) {
        return;
      }

      // Check if we can navigate
      if (targetIndex >= historyCache.current.length) {
        // Rollback the ref since we can't navigate (never allow negative index)
        historyIndexRef.current = Math.max(0, historyIndexRef.current - 1);
        // Keep the draft intact - user stays on their current input
        return;
      }

      const newIndex = targetIndex + 1;
      setHistoryIndex(newIndex);
      updateInput(historyCache.current[targetIndex], true);

      // Show hint once per session after navigating through 2 history entries
      if (newIndex >= 2 && !hasShownSearchHintRef.current) {
        hasShownSearchHintRef.current = true;
        showSearchHint();
      }
    })();
  }, [updateInput, showSearchHint]);

  const onHistoryDown = useCallback((): boolean => {
    // Use the ref for consistent reads
    const currentIndex = historyIndexRef.current;
    if (currentIndex > 1) {
      historyIndexRef.current--;
      setHistoryIndex(currentIndex - 1);
      updateInput(historyCache.current[currentIndex - 2]);
    } else if (currentIndex === 1) {
      historyIndexRef.current = 0;
      setHistoryIndex(0);
      const draftToRestore = lastShownHistoryEntry ?? getArrowHistoryBrowseState().lastShownHistoryEntry;
      setLastShownHistoryEntry(undefined);
      getArrowHistoryBrowseState().initialModeFilter = undefined;
      if (draftToRestore) {
        // Restore the draft with its saved mode if available
        const savedMode = draftToRestore.mode;
        if (savedMode) {
          setInputWithCursor(draftToRestore.display, savedMode, draftToRestore.pastedContents ?? {});
        } else {
          updateInput(draftToRestore);
        }
      } else {
        // When in filtered mode, stay in that mode when clearing input
        setInputWithCursor('', initialModeFilterRef.current ?? 'prompt', {});
      }
    }
    return currentIndex <= 0;
  }, [lastShownHistoryEntry, setHistoryIndex, setLastShownHistoryEntry, updateInput, setInputWithCursor]);

  const resetHistory = useCallback((): void => {
    resetArrowHistoryBrowseState();
    setLastShownHistoryEntry(undefined);
    setHistoryIndex(0);
    historyIndexRef.current = 0;
    resetGenRef.current++;
    initialModeFilterRef.current = undefined;
    lastRecalledValueRef.current = null;
    historyCountGenRef.current++;
    setHistoryTotal(null);
    removeNotification('search-history-hint');
    historyCache.current = [];
    historyCacheModeFilter.current = undefined;
  }, [removeNotification, setHistoryIndex, setLastShownHistoryEntry]);

  const dismissSearchHint = useCallback((): void => {
    removeNotification('search-history-hint');
  }, [removeNotification]);

  const historyEdited = historyIndex > 0 && currentInput !== lastRecalledValueRef.current;

  return {
    historyIndex,
    historyTotal,
    historyEdited,
    setHistoryIndex,
    onHistoryUp,
    onHistoryDown,
    resetHistory,
    dismissSearchHint,
  };
}

import { useKeybindings } from '@anthropic/ink';
import type { SessionEntry } from '../../cli/bg/engine.js';
import type { SuggestionItem } from '../../components/PromptInput/PromptInputFooterSuggestions.js';
import { useVimInput } from '../../hooks/useVimInput.js';
import type { RoutineInfo } from '../../jobs/routines.js';
import type { TemplateInfo } from '../../jobs/templates.js';
import type { VimMode } from '../../types/textInputTypes.js';
import { editPromptInEditor } from '../../utils/promptEditor.js';
import {
  buildCwdBasenameMap,
  fleetAgentsFindQuery,
  hasComposedDispatch,
  jumpFleetViewGroupHeader,
  parseDispatch,
  shouldFleetViewCycleGroupMode,
  type FleetFlatRow,
} from '../fleetView/helpers.js';
import type { FocusArea, ViewMode } from './types.js';

export function useAgentViewKeybindings({
  simpleView,
  clearPending,
  cycleGroupMode,
  handlePin,
  focusArea,
  handleRenameStart,
  handleGroupStart,
  dispatchMode,
  dispatchInput,
  setDispatchInput,
  cursorOffset,
  setCursorOffset,
  flatRows,
  selectedIndex,
  suggestions,
  previewOpen,
  fleetTemplates,
  fleetRoutines,
  sessions,
  selectRowByKeyboard,
  newSessionOpeningRef,
  attachingJobIdRef,
  deleteConfirmSessionId,
  ungroupConfirmSessionId,
  viewMode,
  setError,
  termWidth,
  setVimMode,
  dispatchVimSetModeRef,
}: {
  simpleView: boolean;
  clearPending: () => void;
  cycleGroupMode: () => void;
  handlePin: () => Promise<void>;
  focusArea: FocusArea;
  handleRenameStart: () => void;
  handleGroupStart: () => void;
  dispatchMode: 'prompt' | 'bash';
  dispatchInput: string;
  setDispatchInput: React.Dispatch<React.SetStateAction<string>>;
  cursorOffset: number;
  setCursorOffset: React.Dispatch<React.SetStateAction<number>>;
  flatRows: FleetFlatRow[];
  selectedIndex: number;
  suggestions: SuggestionItem[];
  previewOpen: boolean;
  fleetTemplates: TemplateInfo[];
  fleetRoutines: RoutineInfo[];
  sessions: SessionEntry[];
  selectRowByKeyboard: (idx: number | ((prev: number) => number)) => void;
  newSessionOpeningRef: React.MutableRefObject<boolean>;
  attachingJobIdRef: React.MutableRefObject<string | null>;
  deleteConfirmSessionId: string | null;
  ungroupConfirmSessionId: string | null;
  viewMode: ViewMode;
  setError: React.Dispatch<React.SetStateAction<string | null>>;
  termWidth: number;
  setVimMode: React.Dispatch<React.SetStateAction<VimMode>>;
  dispatchVimSetModeRef: React.MutableRefObject<(mode: VimMode) => void>;
}) {
  // densable 2.1.289 CUt Agents (gold eb=["Agents"] @197646250)
  useKeybindings(
    {
      'agents:switchView': () => {
        if (!shouldFleetViewCycleGroupMode(simpleView)) return;
        clearPending();
        cycleGroupMode();
      },
      'agents:togglePin': () => {
        clearPending();
        void handlePin();
      },
      'agents:rename': () => {
        if (focusArea !== 'list') return;
        clearPending();
        handleRenameStart();
      },
      'agents:setGroup': () => {
        if (focusArea !== 'list') return;
        clearPending();
        handleGroupStart();
      },
      'agents:find': () => {
        if (dispatchMode !== 'prompt') return;
        const next = fleetAgentsFindQuery(dispatchInput, false);
        if (next === null) return;
        const trimmed = dispatchInput.trimStart();
        const trimmedOff = Math.max(0, cursorOffset - (dispatchInput.length - trimmed.length));
        setDispatchInput(next);
        setCursorOffset(Math.max(0, trimmedOff + next.length - trimmed.length));
        clearPending();
      },
      'agents:previousGroup': () => {
        const idx = jumpFleetViewGroupHeader(flatRows, 'agents:previousGroup', selectedIndex, {
          suggestionCount: suggestions.length,
          previewOpen,
          hasComposedDispatch: hasComposedDispatch(
            parseDispatch(
              dispatchMode === 'bash' ? `!${dispatchInput}` : dispatchInput,
              fleetTemplates.map(t => ({ name: t.name })),
              buildCwdBasenameMap(sessions),
              fleetRoutines.map(r => ({ name: r.name })),
            ),
          ),
        });
        if (idx === null) return;
        clearPending();
        if (idx !== selectedIndex) selectRowByKeyboard(idx);
      },
      'agents:nextGroup': () => {
        const idx = jumpFleetViewGroupHeader(flatRows, 'agents:nextGroup', selectedIndex, {
          suggestionCount: suggestions.length,
          previewOpen,
          hasComposedDispatch: hasComposedDispatch(
            parseDispatch(
              dispatchMode === 'bash' ? `!${dispatchInput}` : dispatchInput,
              fleetTemplates.map(t => ({ name: t.name })),
              buildCwdBasenameMap(sessions),
              fleetRoutines.map(r => ({ name: r.name })),
            ),
          ),
        });
        if (idx === null) return;
        clearPending();
        if (idx !== selectedIndex) selectRowByKeyboard(idx);
      },
      // densable 2.1.289 Agents CUt also accepts chat:externalEditor (Chat/Global fallback).
      'chat:externalEditor': () => {
        if (newSessionOpeningRef.current || attachingJobIdRef.current) return;
        if (deleteConfirmSessionId || ungroupConfirmSessionId || viewMode === 'rename') return;
        clearPending();
        const result = editPromptInEditor(dispatchInput);
        if (result.content !== null) {
          setDispatchInput(result.content);
          setCursorOffset(result.content.length);
        } else if (result.error) {
          setError(result.error);
        }
      },
    },
    { context: 'Agents' },
  );

  // densable JIy leftover `u(t)` → GP({honorEditorMode:!0}).
  const dispatchVim = useVimInput({
    value: dispatchInput,
    onChange: setDispatchInput,
    externalOffset: cursorOffset,
    onOffsetChange: setCursorOffset,
    focus: false,
    multiline: true,
    cursorChar: ' ',
    invert: (text: string) => text,
    themeText: (text: string) => text,
    columns: termWidth,
    onModeChange: setVimMode,
  });
  dispatchVimSetModeRef.current = dispatchVim.setMode;
  return dispatchVim;
}

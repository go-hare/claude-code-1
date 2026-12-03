import { Text, useInput } from '@anthropic/ink';
import type * as React from 'react';
import type { AppState } from 'src/state/AppState.js';
import type { FooterItem } from 'src/state/AppStateStore.js';
import { isQueuedCommandEditable } from 'src/utils/messageQueueManager.js';
import { isKbCohesionFixesEnabled } from 'src/utils/systemPromptArms.js';
import { getNativeCSIuTerminalDisplayName } from '../../../commands/terminalSetup/terminalSetup.js';
import { useDoublePress } from '../../../hooks/useDoublePress.js';
import { abortSpeculation } from '../../../services/PromptSuggestion/speculation.js';
import type { Message } from '../../../types/message.js';
import type { PromptInputMode } from '../../../types/textInputTypes.js';
import { isMacosOptionChar, MACOS_OPTION_SPECIAL_CHARS } from '../../../utils/keyboardShortcuts.js';
import { getPlatform } from '../../../utils/platform.js';
import { hasMatchingFunctionHook } from '../../../utils/plugins/functionHooks/state.js';
import { dispatchUiKeyEvent, isUiKeyWayOut } from '../../../utils/plugins/functionHooks/uiRender.js';
import { resolvePaneInkKeyName } from '../../pluginRaster/paneSite.js';
import { getModeFromInput } from '../inputModes.js';
import { computeNfcInsertResult } from '../utils.js';
import type { PromptAddNotification, PromptAppStore, PromptSetAppState } from './types.js';

type QueuedCommand = Parameters<typeof isQueuedCommandEditable>[0];

type UsePromptRawInputParams = {
  input: string;
  cursorOffset: number;
  setCursorOffset: (offset: number) => void;
  mode: PromptInputMode;
  onModeChange: (mode: PromptInputMode) => void;
  messages: Message[];
  isLoading: boolean;
  viewingAgentTaskId: string | undefined;
  queuedCommands: readonly QueuedCommand[];
  setQueueEditIndex: (index: number | null) => void;
  speculation: AppState['speculation'];
  footerItemSelected: FooterItem | null;
  isModalOverlayActive: boolean;
  isSearchingHistory: boolean;
  isSideQuestionVisible?: boolean;
  onDismissSideQuestion?: () => void;
  onShowMessageSelector: () => void;
  helpOpen: boolean;
  setHelpOpen: React.Dispatch<React.SetStateAction<boolean>>;
  showBashesDialog: string | boolean;
  showTeamsDialog: boolean;
  showBridgeDialog: boolean;
  showModelPicker: boolean;
  showFastModePicker: boolean;
  showThinkingToggle: boolean;
  showQuickOpen: boolean;
  showGlobalSearch: boolean;
  showHistoryPicker: boolean;
  liveInputRef: React.MutableRefObject<string>;
  cursorOffsetRef: React.MutableRefObject<number>;
  lastNonEmptyEscAtRef: React.MutableRefObject<number>;
  store: PromptAppStore;
  setAppState: PromptSetAppState;
  addNotification: PromptAddNotification;
  onChange: (value: string) => void;
  popAllCommandsFromQueue: () => boolean;
};

export function usePromptRawInput({
  input,
  cursorOffset,
  setCursorOffset,
  mode,
  onModeChange,
  messages,
  isLoading,
  viewingAgentTaskId,
  queuedCommands,
  setQueueEditIndex,
  speculation,
  footerItemSelected,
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
  lastNonEmptyEscAtRef,
  store,
  setAppState,
  addNotification,
  onChange,
  popAllCommandsFromQueue,
}: UsePromptRawInputParams): void {
  const doublePressEscFromEmpty = useDoublePress(
    () => {},
    () => onShowMessageSelector(),
  );

  const isRawPromptInputActive =
    !isModalOverlayActive &&
    !showBashesDialog &&
    !showTeamsDialog &&
    !showQuickOpen &&
    !showGlobalSearch &&
    !showHistoryPicker &&
    !showBridgeDialog &&
    !showModelPicker &&
    !showFastModePicker &&
    !showThinkingToggle &&
    !isSearchingHistory;

  const hasPromptUiKeyHook = hasMatchingFunctionHook('ui.key');
  // Official 2.1.334 (#179): dispatch `ui.key` for component: 'Prompt' with
  // `isWayOut` bypass so Ctrl+C/Ctrl+D/Ctrl+Z/app:interrupt never get trapped.
  useInput(
    (char, key, event) => {
      if (!isRawPromptInputActive) return;
      const keyName = resolvePaneInkKeyName(char, key);
      const defaultAction =
        keyName === 'return' && (key.shift || key.meta)
          ? 'chat:newline'
          : key.ctrl && keyName === 'r'
            ? 'history:search'
            : key.ctrl && keyName === '_'
              ? 'chat:undo'
              : keyName === 'pageup'
                ? 'scroll:pageUp'
                : keyName === 'pagedown'
                  ? 'scroll:pageDown'
                  : undefined;
      const uiKeyInput = {
        key: keyName,
        ctrl: key.ctrl,
        meta: key.meta,
        shift: key.shift,
        component: 'Prompt' as const,
        requestId: 'prompt',
        ...(defaultAction !== undefined ? { action: defaultAction } : {}),
      };
      if (isUiKeyWayOut(uiKeyInput)) return;
      if (!hasMatchingFunctionHook('ui.key', uiKeyInput)) return;
      event.stopImmediatePropagation();
      void dispatchUiKeyEvent(uiKeyInput)
        .then(res => {
          if (res.consumed) return;
          if (res.action === 'chat:newline') {
            const liveVal = liveInputRef.current;
            const liveOff = cursorOffsetRef.current;
            const nextVal = `${liveVal.slice(0, liveOff)}\n${liveVal.slice(liveOff)}`;
            onChange(nextVal);
            setCursorOffset(liveOff + 1);
          }
        })
        .catch(() => {});
    },
    { isActive: isRawPromptInputActive && hasPromptUiKeyHook, prepend: true },
  );

  useInput(
    (char, key) => {
      // Skip all input handling when any modal, dialog, picker, or history search
      // is active so Escape / characters cannot leak into PromptInput or trigger
      // double-Esc Rewind while a dialog is in the foreground.
      if (!isRawPromptInputActive) {
        return;
      }

      // densable SQw: backspace/delete/ctrl+u|w|k clears queueEditIndex
      if (
        store.getState().queueEditIndex !== null &&
        (key.backspace || key.delete || (key.ctrl && (char === 'u' || char === 'w' || char === 'k')))
      ) {
        setQueueEditIndex(null);
      }

      // Detect failed Alt shortcuts on macOS (Option key produces special characters)
      // Official 2.1.323 (#2100): only show hint when prompt is empty (`D.value === ""`),
      // so typing ø or π inside words on Danish/Norwegian/Faroese/Greek layouts does not
      // trigger the Option-key hint.
      if (getPlatform() === 'macos' && isMacosOptionChar(char) && liveInputRef.current === '') {
        const shortcut = MACOS_OPTION_SPECIAL_CHARS[char];
        const terminalName = getNativeCSIuTerminalDisplayName();
        const jsx = terminalName ? (
          <Text dimColor>
            To enable {shortcut}, set <Text bold>Option as Meta</Text> in {terminalName} preferences (⌘,)
          </Text>
        ) : (
          <Text dimColor>To enable {shortcut}, run /terminal-setup</Text>
        );
        addNotification({
          key: 'option-meta-hint',
          jsx,
          priority: 'immediate',
          timeoutMs: 5000,
        });
        // Don't return - let the character be typed so user sees the issue
      }

      // Type-to-exit footer: printable chars while a pill is selected refocus
      // the input and type the char. Nav keys are captured by useKeybindings
      // above, so anything reaching here is genuinely not a footer action.
      // Bare \n is name "enter" (key.return is false). Windows ConPTY often
      // delivers Enter as \r\n — the \r already ran footer:openSelected; if
      // \n type-to-exits it inserts a newline and clears the pill (flash,
      // first Enter looks like it missed).
      if (footerItemSelected && char && char !== '\n' && !key.ctrl && !key.meta && !key.escape && !key.return) {
        const liveVal = liveInputRef.current;
        const liveOff = cursorOffsetRef.current;
        const { newInput, newOffset } = computeNfcInsertResult(liveVal, liveOff, char);
        setAppState(prev =>
          prev.footerSelection === null ? prev : { ...prev, footerSelection: null, idleTeammatesExpanded: false },
        );
        onChange(newInput);
        const enteredMode =
          mode === 'prompt' &&
          liveOff === 0 &&
          newInput.length === liveVal.length + 1 &&
          getModeFromInput(newInput) !== 'prompt';
        if (!enteredMode) {
          cursorOffsetRef.current = newOffset;
          setCursorOffset(newOffset);
        }
        return;
      }

      // densable Ys: (Xe===0 || (lte() && escape)) && (escape || VEc || ctrl+u)
      if (
        (cursorOffset === 0 || (isKbCohesionFixesEnabled() && key.escape)) &&
        (key.escape || key.backspace || key.delete || (key.ctrl && char === 'u'))
      ) {
        onModeChange('prompt');
        setHelpOpen(false);
      }

      // Exit help mode when backspace is pressed and input is empty
      if (helpOpen && input === '' && (key.backspace || key.delete)) {
        setHelpOpen(false);
      }

      // Handle ESC key press
      if (key.escape) {
        // Abort active speculation
        if (speculation.status === 'active') {
          abortSpeculation(setAppState);
          return;
        }

        // Dismiss side question response if visible
        if (isSideQuestionVisible && onDismissSideQuestion) {
          onDismissSideQuestion();
          return;
        }

        // densable $l: Esc while selecting a queued row clears index first
        // (before help-close) so highlight does not survive an extra Esc.
        if (store.getState().queueEditIndex !== null) {
          setQueueEditIndex(null);
          return;
        }

        // Close help menu if open
        if (helpOpen) {
          setHelpOpen(false);
          return;
        }

        // If a footer item is selected, let the Footer keybinding handle it
        if (footerItemSelected) {
          return;
        }

        // #109 (2.1.326): never pop main conversation's queued commands on Esc
        // while viewing a subagent or teammate.
        if (!isKbCohesionFixesEnabled() && !viewingAgentTaskId) {
          const hasEditable = queuedCommands.some(isQueuedCommandEditable);
          if (
            hasEditable &&
            (popAllCommandsFromQueue() ||
              !(queuedCommands.some(isQueuedCommandEditable) && liveInputRef.current === input))
          ) {
            return;
          }
        }

        // #167 (2.1.326): do not open Rewind from key-repeat Esc right after
        // holding Esc cleared typed text.
        if (messages.length > 0 && !input && !isLoading && Date.now() - lastNonEmptyEscAtRef.current >= 800) {
          doublePressEscFromEmpty();
        }
      }

      if (key.return && helpOpen) {
        setHelpOpen(false);
      }
    },
    { isActive: isRawPromptInputActive },
  );
}

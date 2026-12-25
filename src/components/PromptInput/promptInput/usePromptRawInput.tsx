import {
  chordToString,
  isKeyboardSelectionStartKey,
  isOpenLinkUnderCursorKey,
  matchEffortAdjustKey,
  replayInputEvent,
  stepEffortLevel,
  Text,
  useApp,
  useInput,
  useOptionalKeybindingContext,
  useSelection,
  useStdin,
  type KeyHoldAsker,
  type KeyHoldKey,
} from '@anthropic/ink';
import * as React from 'react';
import type { AppState } from 'src/state/AppState.js';
import type { FooterItem } from 'src/state/AppStateStore.js';
import { isQueuedCommandEditable } from 'src/utils/messageQueueManager.js';
import { isKbCohesionFixesEnabled } from 'src/utils/systemPromptArms.js';
import { getNativeCSIuTerminalDisplayName } from '../../../commands/terminalSetup/terminalSetup.js';
import { useDoublePress } from '../../../hooks/useDoublePress.js';
import { abortSpeculation } from '../../../services/PromptSuggestion/speculation.js';
import type { Message } from '../../../types/message.js';
import type { PromptInputMode } from '../../../types/textInputTypes.js';
import { openBrowser } from '../../../utils/browser.js';
import {
  getSupportedEffortLevels,
  levelSessionEffort,
  pdSessionEffort,
  resolveAppliedEffort,
} from '../../../utils/effort.js';
import { isFullscreenActive } from '../../../utils/fullscreen.js';
import { getMainLoopModel } from '../../../utils/model/model.js';
import { isMacosOptionChar, MACOS_OPTION_SPECIAL_CHARS } from '../../../utils/keyboardShortcuts.js';
import { getPlatform } from '../../../utils/platform.js';
import { getPanesState } from '../../../utils/plugins/functionHooks/panes.js';
import { fhState, hasMatchingFunctionHook } from '../../../utils/plugins/functionHooks/state.js';
import {
  dispatchUiKeyEvent,
  isUiKeyWayOut,
  isUnboundUiKeyChord,
} from '../../../utils/plugins/functionHooks/uiRender.js';
import { notePromptDigitOrigin } from '../../FeedbackSurvey/useDebouncedDigitInput.js';
import { resolveKeyHoldUiKeyName, resolvePaneInkKeyName } from '../../pluginRaster/paneSite.js';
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
  const { askKeys } = useApp();
  const { internal_eventEmitter } = useStdin();
  const keybindingCtx = useOptionalKeybindingContext();
  const selection = useSelection();

  const resolvePromptDefaultAction = (
    keyName: string,
    mods: { ctrl: boolean; shift: boolean; meta: boolean },
  ): string | undefined =>
    keyName === 'return' && (mods.shift || mods.meta)
      ? 'chat:newline'
      : mods.ctrl && keyName === 'r'
        ? 'history:search'
        : mods.ctrl && keyName === '_'
          ? 'chat:undo'
          : keyName === 'pageup'
            ? 'scroll:pageUp'
            : keyName === 'pagedown'
              ? 'scroll:pageDown'
              : undefined;

  const runSwappedPromptAction = (action: string): boolean => {
    if (action === 'chat:newline') {
      const liveVal = liveInputRef.current;
      const liveOff = cursorOffsetRef.current;
      const nextVal = `${liveVal.slice(0, liveOff)}\n${liveVal.slice(liveOff)}`;
      onChange(nextVal);
      setCursorOffset(liveOff + 1);
      return true;
    }
    return keybindingCtx?.invokeAction(action) === true;
  };

  const isAnyPluginFocusSiteHeld = (): boolean => {
    if (getPanesState().focusedId !== null) return true;
    for (const site of fhState().pluginFocusSites.values()) {
      if (site.host?.isHeldNow() === true) return true;
    }
    return false;
  };

  // Official 2.1.334 (`Zv` in chunk-2jzab4yg.js, #179): register on App's
  // `askKeys` KeyHold so unconsumed keys replay through normal Ink dispatch
  // (BaseTextInput.onKeyDown + KeybindingSetup + useInput) without ever being
  // swallowed, `isWayOut` bypasses escape-hatch keys, and `promptAsker` yields
  // whenever any plugin focus site (AbovePrompt/Pane) is held so at most ONE
  // seat is active at any instant.
  const promptAskerImpl: KeyHoldAsker = {
    seat: () => (isRawPromptInputActive && !isAnyPluginFocusSiteHeld() ? 'Prompt:site:prompt' : undefined),
    isWayOut(holdKey: KeyHoldKey) {
      const keyName = resolveKeyHoldUiKeyName(holdKey);
      if (keyName === undefined) return false;
      const defaultAction = resolvePromptDefaultAction(keyName, holdKey);
      return isUiKeyWayOut({
        key: keyName,
        ctrl: holdKey.ctrl,
        ...(defaultAction !== undefined ? { action: defaultAction } : {}),
      });
    },
    askFor(holdKey: KeyHoldKey) {
      if (!isRawPromptInputActive || isAnyPluginFocusSiteHeld() || holdKey.superKey) return undefined;
      const keyName = resolveKeyHoldUiKeyName(holdKey);
      if (keyName === undefined) return undefined;
      const pendingChord = keybindingCtx?.pendingChord;
      if (pendingChord !== null && pendingChord !== undefined) {
        // #308 (2.1.337): forward unbound chords starting with a bound prefix
        // and ending in a letter (e.g. "ctrl+x c") whole as `key` in `ui.key`.
        const chordCandidate =
          !holdKey.ctrl && !holdKey.meta && !holdKey.shift && /^[a-z]$/i.test(keyName)
            ? `${pendingChord} ${keyName.toLowerCase()}`
            : undefined;
        if (chordCandidate === undefined || !isUnboundUiKeyChord(chordCandidate)) {
          return undefined;
        }
        const chordInput = {
          key: chordCandidate,
          ctrl: false,
          meta: false,
          shift: false,
          component: 'Prompt' as const,
          requestId: 'site:prompt',
        };
        if (!hasMatchingFunctionHook('ui.key', chordInput)) return undefined;
        return async ({ signal, pass, take }) => {
          const res = await dispatchUiKeyEvent(chordInput, { signal });
          if (res.consumed) {
            take('ui.key');
            return;
          }
          pass(() => false);
        };
      }
      const defaultAction = resolvePromptDefaultAction(keyName, holdKey);
      const uiKeyInput = {
        key: keyName,
        ctrl: holdKey.ctrl,
        meta: holdKey.meta,
        shift: holdKey.shift,
        component: 'Prompt' as const,
        requestId: 'site:prompt',
        ...(defaultAction !== undefined ? { action: defaultAction } : {}),
      };
      if (isUiKeyWayOut(uiKeyInput)) return undefined;
      if (!hasMatchingFunctionHook('ui.key', uiKeyInput)) return undefined;
      return async ({ signal, pass, take }) => {
        const res = await dispatchUiKeyEvent(uiKeyInput, { signal });
        if (res.consumed) {
          take('ui.key');
          return;
        }
        const swappedAction = res.action;
        pass(() =>
          swappedAction !== undefined && swappedAction !== uiKeyInput.action
            ? runSwappedPromptAction(swappedAction)
            : false,
        );
      };
    },
  };
  const [promptAsker] = React.useState<KeyHoldAsker>(() => ({ ...promptAskerImpl }));
  React.useLayoutEffect(() => {
    Object.assign(promptAsker, promptAskerImpl);
  });
  React.useLayoutEffect(() => askKeys?.(promptAsker), [askKeys, promptAsker]);

  // Fallback for direct `internal_eventEmitter.emit('input', inputEvent)` paths
  // (e.g. harnesses without Ink `<App>` `askKeys`): replay unconsumed events
  // via `replayInputEvent` with `event.isReplayed` guard so downstream
  // listeners always receive the keystroke.
  useInput(
    (char, key, event) => {
      if (!isRawPromptInputActive || isAnyPluginFocusSiteHeld() || event.isReplayed) return;
      const keyName = resolvePaneInkKeyName(char, key);
      const defaultAction = resolvePromptDefaultAction(keyName, key);
      const uiKeyInput = {
        key: keyName,
        ctrl: key.ctrl,
        meta: key.meta,
        shift: key.shift,
        component: 'Prompt' as const,
        requestId: 'site:prompt',
        ...(defaultAction !== undefined ? { action: defaultAction } : {}),
      };
      if (isUiKeyWayOut(uiKeyInput)) return;
      if (!hasMatchingFunctionHook('ui.key', uiKeyInput)) return;
      event.stopImmediatePropagation();
      void dispatchUiKeyEvent(uiKeyInput)
        .then(res => {
          if (res.consumed) return;
          if (res.action !== undefined && res.action !== uiKeyInput.action) {
            if (runSwappedPromptAction(res.action)) return;
          }
          replayInputEvent(internal_eventEmitter, event);
        })
        .catch(() => {
          replayInputEvent(internal_eventEmitter, event);
        });
    },
    { isActive: isRawPromptInputActive && hasPromptUiKeyHook && !askKeys, prepend: true },
  );

  useInput(
    (char, key) => {
      // Skip all input handling when any modal, dialog, picker, or history search
      // is active so Escape / characters cannot leak into PromptInput or trigger
      // double-Esc Rewind while a dialog is in the foreground.
      if (!isRawPromptInputActive) {
        return;
      }

      // Official 2.1.348: fullscreen keyboard cursor selection mode (Shift+Left
      // at empty prompt enters, arrows/Shift+arrows move/extend, Ctrl+] opens link,
      // Esc exits).
      if (isFullscreenActive()) {
        if (selection.isKeyboardSelectionActive()) {
          if (key.escape) {
            selection.exitKeyboardSelection();
            return;
          }
          if (isOpenLinkUnderCursorKey(char, key)) {
            const url = selection.getLinkUnderKeyboardCursor();
            if (url) {
              void openBrowser(url);
            }
            return;
          }
          if (key.leftArrow || key.rightArrow || key.upArrow || key.downArrow) {
            const dx = key.leftArrow ? -1 : key.rightArrow ? 1 : 0;
            const dy = key.upArrow ? -1 : key.downArrow ? 1 : 0;
            selection.moveKeyboardCursor(dx, dy, Boolean(key.shift));
            return;
          }
        } else if (isKeyboardSelectionStartKey(key, liveInputRef.current)) {
          selection.enterKeyboardSelection();
          return;
        }
      }

      // Official 2.1.354: Shift+Up / Shift+Down & Ctrl+X = / Ctrl+X - effort adjustment.
      if (!selection.hasSelection()) {
        const pendingChord = keybindingCtx?.pendingChord;
        const isPendingCtrlX =
          pendingChord !== null && pendingChord !== undefined && chordToString(pendingChord) === 'ctrl+x';
        const effortDir = matchEffortAdjustKey(char, key, isPendingCtrlX);
        if (effortDir !== null) {
          const state = store.getState();
          const model = state.mainLoopModel ?? getMainLoopModel();
          const supportedLevels = getSupportedEffortLevels(model);
          if (supportedLevels.length > 0) {
            const applied = resolveAppliedEffort(model, pdSessionEffort(state, model));
            const current =
              typeof applied === 'string' && supportedLevels.includes(applied) ? applied : supportedLevels[0]!;
            const next = stepEffortLevel(current, effortDir, supportedLevels);
            if (next !== current) {
              setAppState(prev => ({ ...prev, sessionEffort: levelSessionEffort(next) }));
              addNotification({
                key: 'effort-adjust',
                jsx: (
                  <Text dimColor>
                    Effort set to <Text bold>{next}</Text>
                  </Text>
                ),
                priority: 'immediate',
                timeoutMs: 2500,
              });
            }
          }
          return;
        }
      }

      // #394 (2.1.337): record typed keystroke origin so above-prompt number
      // shortcuts can distinguish live typing from pasted/history-recalled digits.
      if (char && !key.ctrl && !key.meta && !key.escape && !key.return) {
        notePromptDigitOrigin('typed', char);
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

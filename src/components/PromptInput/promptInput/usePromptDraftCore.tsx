import { Ns, useProbeExternalClear } from '@anthropic/ink';
import * as React from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { PromptInputMode, VimMode } from '../../../types/textInputTypes.js';
import type { PastedContent } from '../../../utils/config.js';
import { logForDebugging } from '../../../utils/debug.js';
import { isFullscreenActive } from '../../../utils/fullscreen.js';
import { TRUNCATE_INPUT_THRESHOLD } from '../useMaybeTruncateInput.js';
import {
  createLeftArrowGestureState,
  type LeftArrowGestureState,
  noteLeftArrowInputEmptied,
} from '../../../utils/leftArrowGesture.js';
import {
  createPromptChangeCoordinator,
  createPromptEditComposer,
  hasMatchingFunctionHook,
  type PromptChangeOrigin,
} from '../../../utils/plugins/functionHooksModules.js';
import type { PromptDraftController } from '../../../utils/promptDraftController.js';
import {
  clampNormalModeCursorOffset,
  resolveRemountCursorOffset,
  savePromptInputCursorOffset,
  setPromptInputStoreVimMode,
} from '../../../utils/promptInputCursorStore.js';
import { mergePastedContentsDualWrite } from '../inputPaste.js';
import { isVimModeEnabled } from '../utils.js';
import { type InsertTextHandle, noopSubscribe, nullDraftSnapshot, type TrackAndSetInput } from './types.js';

type UsePromptDraftCoreParams = {
  draftController?: PromptDraftController;
  inputProp: string;
  onInputChange: (value: string) => void;
  onModeChange: (mode: PromptInputMode) => void;
  pastedContents: Record<number, PastedContent>;
  vimMode: VimMode;
  setVimMode: (mode: VimMode) => void;
  insertTextRef?: React.MutableRefObject<InsertTextHandle | null>;
};

export function usePromptDraftCore({
  draftController,
  inputProp,
  onInputChange,
  onModeChange,
  pastedContents,
  vimMode,
  setVimMode,
  insertTextRef,
}: UsePromptDraftCoreParams): {
  input: string;
  vimEnabled: boolean;
  cursorOffset: number;
  setCursorOffset: React.Dispatch<React.SetStateAction<number>>;
  setVimModeAndStore: (nextMode: VimMode) => void;
  handleClearScreen: () => void;
  leftArrowHintShown: boolean;
  setLeftArrowHintShown: React.Dispatch<React.SetStateAction<boolean>>;
  leftArrowGestureRef: React.MutableRefObject<LeftArrowGestureState>;
  leftArrowArmTimerRef: React.MutableRefObject<ReturnType<typeof setTimeout> | null>;
  liveInputRef: React.MutableRefObject<string>;
  cursorOffsetRef: React.MutableRefObject<number>;
  pastedContentsRef: React.MutableRefObject<Record<number, PastedContent>>;
  keepsFullTextRef: React.MutableRefObject<boolean>;
  vimModeRef: React.MutableRefObject<VimMode>;
  onModeChangeRef: React.MutableRefObject<(mode: PromptInputMode) => void>;
  lastNonEmptyEscAtRef: React.MutableRefObject<number>;
  trackAndSetInput: TrackAndSetInput;
} {
  // densable HWe: when draftController is present, value comes from P$ snapshot
  // — not parent React state — so typing does not re-render REPL/Messages.
  const draftSnapshot = useSyncExternalStore(
    draftController?.subscribe ?? noopSubscribe,
    draftController?.getSnapshot ?? nullDraftSnapshot,
    draftController?.getSnapshot ?? nullDraftSnapshot,
  );
  const input = draftController ? (draftSnapshot?.value ?? '') : inputProp;

  // densable 2.1.238 #36 dT: ctrl+l / cmd+k bump → useLayoutEffect forceRedraw.
  const [clearScreenTick, setClearScreenTick] = useState(0);
  useLayoutEffect(() => {
    if (clearScreenTick === 0) return;
    Ns().get(process.stdout)?.forceRedraw();
  }, [clearScreenTick]);
  // densable Wzg — iTerm/Apple DECXCPR poll; probe itself forceRedraws (no extra onDetected).
  useProbeExternalClear(isFullscreenActive());
  const handleClearScreen = useCallback(() => {
    setClearScreenTick(n => n + 1);
  }, []);

  // densable #15: remount restores the draft cursor + Oyr clamp in NORMAL.
  const vimEnabled = isVimModeEnabled();
  const [cursorOffset, setCursorOffset] = useState<number>(() =>
    resolveRemountCursorOffset({
      input,
      vimEnabled,
      vimMode,
    }),
  );
  // Persist caret on unmount (ctrl+o transcript remount / overlay).
  const remountCursorOffsetRef = React.useRef(cursorOffset);
  remountCursorOffsetRef.current = cursorOffset;
  useEffect(
    () => () => {
      savePromptInputCursorOffset(remountCursorOffsetRef.current);
    },
    [],
  );
  // densable q4a: keep $4.vimMode in sync; reset INSERT when vim disabled.
  const setVimModeAndStore = React.useCallback(
    (nextMode: VimMode) => {
      setPromptInputStoreVimMode(nextMode);
      setVimMode(nextMode);
    },
    [setVimMode],
  );
  useEffect(() => {
    if (!vimEnabled) {
      setPromptInputStoreVimMode('INSERT');
    }
  }, [vimEnabled]);

  // densable composer Cc("prompt.edit") + Wie setHooked + Xco.record.
  // Official 2.1.333 (#318): pass the current prompt text to the matcher check
  // so non-matching `prompt.edit` hooks don't slow down unrelated keystrokes.
  const promptEditHooked = hasMatchingFunctionHook('prompt.edit', { text: input });
  const promptEditComposerRef = useRef<ReturnType<typeof createPromptEditComposer> | null>(null);
  const promptChangeCoordinatorRef = useRef<ReturnType<typeof createPromptChangeCoordinator> | null>(null);
  const [leftArrowHintShown, setLeftArrowHintShown] = useState(false);
  /** densable odp/idp/sdp gesture state (2.1.218 editing-quiet confirm) */
  const leftArrowGestureRef = useRef(createLeftArrowGestureState());
  const leftArrowArmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevInputForLeftArrowRef = useRef(input);
  // densable: stamp editedEmptyAtMs when text goes non-empty → empty
  if (prevInputForLeftArrowRef.current !== '' && input === '') {
    noteLeftArrowInputEmptied(leftArrowGestureRef.current);
  }
  prevInputForLeftArrowRef.current = input;

  // Track the last input value set via internal handlers so we can detect
  // external input changes (e.g. speech-to-text injection) and move cursor to end.
  // densable: NORMAL remount/external path applies Oyr (not RgE) on NFC text.
  const lastInternalInputRef = React.useRef(input);
  const isExternalInputChange = input !== lastInternalInputRef.current;
  if (isExternalInputChange) {
    const nextOffset =
      vimEnabled && vimMode === 'NORMAL'
        ? clampNormalModeCursorOffset(input.normalize('NFC'), input.length)
        : input.length;
    setCursorOffset(nextOffset);
    lastInternalInputRef.current = input;
  }
  // Synchronous ref for keybinding handlers (chat:submit) that fire within the
  // same stdin batch as TextInput's onChange.
  const liveInputRef = React.useRef(input);
  const prevPropInputRef = React.useRef(input);
  const pendingExternalChangeRef = React.useRef<{ before: string; after: string } | null>(null);
  if (input !== prevPropInputRef.current) {
    if (isExternalInputChange) {
      pendingExternalChangeRef.current = { before: prevPropInputRef.current, after: input };
    }
    prevPropInputRef.current = input;
    liveInputRef.current = input;
  }
  const cursorOffsetRef = React.useRef(cursorOffset);
  cursorOffsetRef.current = cursorOffset;
  const draftControllerRef = React.useRef(draftController);
  draftControllerRef.current = draftController;
  const onInputChangeRef = React.useRef(onInputChange);
  onInputChangeRef.current = onInputChange;
  const vimModeRef = useRef(vimMode);
  vimModeRef.current = vimMode;
  const onModeChangeRef = useRef(onModeChange);
  onModeChangeRef.current = onModeChange;
  const lastNonEmptyEscAtRef = useRef(0);

  if (promptChangeCoordinatorRef.current === null) {
    promptChangeCoordinatorRef.current = createPromptChangeCoordinator(() => ({
      text: liveInputRef.current,
      cursor: cursorOffsetRef.current,
    }));
  }
  useLayoutEffect(() => {
    const ext = pendingExternalChangeRef.current;
    if (ext !== null) {
      pendingExternalChangeRef.current = null;
      promptChangeCoordinatorRef.current?.changed({
        before: ext.before,
        after: ext.after,
        origin: { kind: 'landing' },
      });
    }
  }, [input]);
  if (promptEditComposerRef.current === null) {
    promptEditComposerRef.current = createPromptEditComposer({
      read: () => ({
        text: liveInputRef.current,
        cursor: cursorOffsetRef.current,
      }),
      commit: box => {
        lastInternalInputRef.current = box.text;
        liveInputRef.current = box.text;
        const draft = draftControllerRef.current;
        if (draft) {
          draft.setValueWithCursor(box.text, box.cursor);
        } else {
          onInputChangeRef.current(box.text);
        }
        setCursorOffset(box.cursor);
      },
    });
  }
  useEffect(() => {
    promptEditComposerRef.current?.setHooked(promptEditHooked);
    logForDebugging(
      promptEditHooked
        ? 'prompt.edit: hooked; the composer relays its edits to the chain'
        : 'prompt.edit: unhooked; the composer relays nothing',
    );
  }, [promptEditHooked]);
  useEffect(
    () => () => {
      promptEditComposerRef.current?.dispose();
      promptChangeCoordinatorRef.current?.dispose();
    },
    [],
  );

  // densable 2.1.211 ht dual-write for N1 / multi-paste / submit.
  const pastedContentsRef = React.useRef(pastedContents);
  pastedContentsRef.current = mergePastedContentsDualWrite(
    pastedContents,
    pastedContentsRef.current,
    liveInputRef.current,
  );
  const keepsFullTextRef = useRef(false);

  // Wrap onInputChange to track internal changes before they trigger re-render
  const trackAndSetInput = React.useCallback(
    (value: string, key?: string, origin?: PromptChangeOrigin) => {
      if (value === '') {
        keepsFullTextRef.current = false;
      }
      const before = { text: liveInputRef.current, cursor: cursorOffsetRef.current };
      lastInternalInputRef.current = value;
      liveInputRef.current = value;
      if (draftController) {
        draftController.setValue(value);
      } else {
        onInputChange(value);
      }
      promptEditComposerRef.current?.record({
        before,
        after: { text: value, cursor: cursorOffsetRef.current },
        ...(key !== undefined ? { key } : {}),
      });
      promptChangeCoordinatorRef.current?.changed({
        before: before.text,
        after: value,
        origin,
      });
    },
    [draftController, onInputChange],
  );

  // Expose an insertText function so callers (e.g. STT) can splice text at the
  // current cursor position instead of replacing the entire input.
  if (insertTextRef) {
    insertTextRef.current = {
      cursorOffset,
      insert: (text: string) => {
        const needsSpace = cursorOffset === input.length && input.length > 0 && !/\s$/.test(input);
        const insertText = needsSpace ? ' ' + text : text;
        const newValue = input.slice(0, cursorOffset) + insertText + input.slice(cursorOffset);
        const nextCursor = cursorOffset + insertText.length;
        // Official 2.1.332 #37: keep full dictated text past 10,000 chars so
        // auto-truncation does not mutate input and drop subsequent dictation.
        if (newValue.length > TRUNCATE_INPUT_THRESHOLD) {
          keepsFullTextRef.current = true;
        }
        lastInternalInputRef.current = newValue;
        liveInputRef.current = newValue;
        if (draftController) {
          draftController.setValueWithCursor(newValue, nextCursor);
        } else {
          onInputChange(newValue);
        }
        setCursorOffset(nextCursor);
      },
      setInputWithCursor: (value: string, cursor: number) => {
        // Official 2.1.332 #37: mark full text kept when dictation grows past
        // TRUNCATE_INPUT_THRESHOLD (10,000) so auto-truncation never drops words.
        if (value.length > TRUNCATE_INPUT_THRESHOLD) {
          keepsFullTextRef.current = true;
        }
        lastInternalInputRef.current = value;
        liveInputRef.current = value;
        if (draftController) {
          draftController.setValueWithCursor(value, cursor);
        } else {
          onInputChange(value);
        }
        setCursorOffset(cursor);
      },
    };
  }

  return {
    input,
    vimEnabled,
    cursorOffset,
    setCursorOffset,
    setVimModeAndStore,
    handleClearScreen,
    leftArrowHintShown,
    setLeftArrowHintShown,
    leftArrowGestureRef,
    leftArrowArmTimerRef,
    liveInputRef,
    cursorOffsetRef,
    pastedContentsRef,
    keepsFullTextRef,
    vimModeRef,
    onModeChangeRef,
    lastNonEmptyEscAtRef,
    trackAndSetInput,
  };
}

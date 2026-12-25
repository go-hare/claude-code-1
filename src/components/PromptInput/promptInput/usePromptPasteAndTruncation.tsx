import type { Key } from '@anthropic/ink';
import type * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { logEvent } from 'src/services/analytics/index.js';
import stripAnsi from 'strip-ansi';
import {
  formatImageRef,
  formatPastedTextRef,
  getPastedTextRefNumLines,
  parseReferences,
  seedPasteIdCounter,
} from '../../../history.js';
import type { UseInputBufferResult } from '../../../hooks/useInputBuffer.js';
import { subscribeImageReadStart } from '../../../hooks/usePasteHandler.js';
import { getShortcutDisplay } from '../../../keybindings/shortcutFormat.js';
import type { Message } from '../../../types/message.js';
import type { PromptInputMode, VimMode } from '../../../types/textInputTypes.js';
import type { PastedContent } from '../../../utils/config.js';
import { env } from '../../../utils/env.js';
import { getImageFromClipboard, getMissingLinuxClipboardPackage, PASTE_THRESHOLD } from '../../../utils/imagePaste.js';
import type { ImageDimensions } from '../../../utils/imageResizer.js';
import { cacheImagePath, storeImage } from '../../../utils/imageStore.js';
import { getPlatform } from '../../../utils/platform.js';
import { stampSlashNameOnlyPastedGaps } from '../../../utils/ultraplanKeyword.js';
import { getModeFromInput, getValueFromInput } from '../inputModes.js';
import { notePromptDigitOrigin } from '../../FeedbackSurvey/useDebouncedDigitInput.js';

/**
 * Official 2.1.337 (#315): strip the common copied left margin (leading spaces)
 * from multi-line commands pasted into shell mode (`!`), e.g. when copied from
 * Claude's indented replies, while preserving relative indentation.
 */
export function dedentShellModePaste(text: string): string {
  if (!text.includes('\n')) return text;
  const lines = text.split('\n');
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    let spaces = 0;
    while (spaces < line.length && line[spaces] === ' ') spaces++;
    if (spaces < minIndent) minIndent = spaces;
    if (minIndent === 0) return text;
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) return text;
  return lines.map(line => (line.trim().length === 0 ? '' : line.slice(minIndent))).join('\n');
}
import {
  noteUserEditForTruncation,
  TRUNCATE_INPUT_THRESHOLD,
  useMaybeTruncateInput,
} from '../useMaybeTruncateInput.js';
import { computeNfcInsertResult, shouldInsertLazySpaceAfterImagePill } from '../utils.js';
import { getInitialPasteId, inlinePasteVariants, isTrackablePaste, matchesWithCombiningMarks } from './helpers.js';
import type { PromptAddNotification, PromptSetAppState, TrackAndSetInput } from './types.js';

type UsePromptPasteAndTruncationParams = {
  input: string;
  mode: PromptInputMode;
  rows: number;
  isLoading: boolean;
  messages: Message[];
  pastedContents: Record<number, PastedContent>;
  setPastedContents: React.Dispatch<React.SetStateAction<Record<number, PastedContent>>>;
  pastedContentsRef: React.MutableRefObject<Record<number, PastedContent>>;
  liveInputRef: React.MutableRefObject<string>;
  cursorOffsetRef: React.MutableRefObject<number>;
  keepsFullTextRef: React.MutableRefObject<boolean>;
  vimEnabled: boolean;
  vimMode: VimMode;
  vimModeRef: React.MutableRefObject<VimMode>;
  onModeChange: (mode: PromptInputMode) => void;
  onModeChangeRef: React.MutableRefObject<(mode: PromptInputMode) => void>;
  maxVisibleLines: number | undefined;
  trackAndSetInput: TrackAndSetInput;
  setCursorOffset: (offset: number) => void;
  pushToBuffer: UseInputBufferResult['pushToBuffer'];
  setAppState: PromptSetAppState;
  setHelpOpen: React.Dispatch<React.SetStateAction<boolean>>;
  addNotification: PromptAddNotification;
};

export function usePromptPasteAndTruncation({
  input,
  mode,
  rows,
  isLoading,
  messages,
  pastedContents,
  setPastedContents,
  pastedContentsRef,
  liveInputRef,
  cursorOffsetRef,
  keepsFullTextRef,
  vimEnabled,
  vimMode,
  vimModeRef,
  onModeChange,
  onModeChangeRef,
  maxVisibleLines,
  trackAndSetInput,
  setCursorOffset,
  pushToBuffer,
  setAppState,
  setHelpOpen,
  addNotification,
}: UsePromptPasteAndTruncationParams): {
  removedPastedContentsRef: React.MutableRefObject<Record<number, PastedContent>>;
  removedPastedContentsOrderRef: React.MutableRefObject<number[]>;
  showExpandPasteHint: boolean;
  clearExpandPasteHint: () => void;
  insertTextAtCursor: (text: string) => void;
  onImagePaste: (
    image: string,
    mediaType?: string,
    filename?: string,
    dimensions?: ImageDimensions,
    sourcePath?: string,
  ) => void;
  onTextPaste: (rawText: string) => void;
  lazySpaceInputFilter: (input: string, key: Key) => string;
  handleImagePaste: () => void;
} {
  // Counter for paste IDs (shared between images and text).
  // Compute initial value once from existing messages (for --continue/--resume).
  // useRef(fn()) evaluates fn() on every render and discards the result after
  // mount — getInitialPasteId walks all messages + regex-scans text blocks,
  // so guard with a lazy-init pattern to run it exactly once.
  const nextPasteIdRef = useRef(-1);
  if (nextPasteIdRef.current === -1) {
    nextPasteIdRef.current = getInitialPasteId(messages);
    // densable p6e/zG: keep session allocator above resume max so f6e renumbers
    // do not collide with live nextPasteIdRef minting.
    seedPasteIdCounter(nextPasteIdRef.current);
  }
  const advanceNextPasteIdAbove = useCallback((contents: Record<number, PastedContent>) => {
    let maxId = 0;
    for (const key of Object.keys(contents)) {
      const id = Number(key);
      if (Number.isFinite(id) && id > maxId) {
        maxId = id;
      }
    }
    if (maxId >= nextPasteIdRef.current) {
      nextPasteIdRef.current = maxId + 1;
      seedPasteIdCounter(nextPasteIdRef.current);
    }
  }, []);
  useEffect(() => {
    advanceNextPasteIdAbove(pastedContents);
  }, [pastedContents, advanceNextPasteIdAbove]);
  const allocatePasteId = useCallback((): number => {
    advanceNextPasteIdAbove(pastedContentsRef.current);
    const id = nextPasteIdRef.current++;
    seedPasteIdCounter(nextPasteIdRef.current);
    return id;
  }, [advanceNextPasteIdAbove, pastedContentsRef]);

  // Armed by onImagePaste; if the very next keystroke is a non-space
  // printable, inputFilter prepends a space before it. Any other input
  // (arrow, escape, backspace, paste, space) disarms without inserting.
  const pendingSpaceAfterPillRef = useRef(false);

  const handleTruncatePastedContents = useCallback(
    (nextContents: Record<number, PastedContent>) => {
      advanceNextPasteIdAbove(nextContents);
      pastedContentsRef.current = nextContents;
      setPastedContents(nextContents);
    },
    [advanceNextPasteIdAbove, pastedContentsRef, setPastedContents],
  );

  useMaybeTruncateInput({
    input,
    pastedContents,
    onInputChange: trackAndSetInput,
    setCursorOffset,
    setPastedContents: handleTruncatePastedContents,
    keepsFullTextRef,
    nextPasteIdRef,
  });

  // #147 (2.1.326): stash orphaned pastedContents so deleting `[Image #N]` and
  // yanking it back with Ctrl+Y restores the image attachment. Capped at an
  // LRU of 10 entries so deleted base64 images cannot accumulate unboundedly.
  const MAX_REMOVED_PASTED_CONTENTS = 10;
  const removedPastedContentsRef = useRef<Record<number, PastedContent>>({});
  const removedPastedContentsOrderRef = useRef<number[]>([]);
  // Reset stashed pastes when conversation is cleared (e.g. `/clear`) so deleted
  // base64 image blobs are not retained in memory across sessions.
  const prevMessagesLengthRef = useRef(messages.length);
  useEffect(() => {
    if (prevMessagesLengthRef.current > 0 && messages.length === 0) {
      removedPastedContentsRef.current = {};
      removedPastedContentsOrderRef.current = [];
    }
    prevMessagesLengthRef.current = messages.length;
  }, [messages.length]);

  // #171 (2.1.326): "paste again to expand" hint with auto-clear when the paste is
  // sent, deleted, or cleared so it never hides mode and `esc to interrupt`.
  const [showExpandPasteHint, setShowExpandPasteHint] = useState(false);
  const lastCollapsedPasteIdRef = useRef<number | null>(null);
  const expandPasteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearExpandPasteHint = useCallback(() => {
    if (expandPasteTimerRef.current !== null) {
      clearTimeout(expandPasteTimerRef.current);
      expandPasteTimerRef.current = null;
    }
    lastCollapsedPasteIdRef.current = null;
    setShowExpandPasteHint(false);
  }, []);
  useEffect(() => {
    return () => {
      if (expandPasteTimerRef.current !== null) {
        clearTimeout(expandPasteTimerRef.current);
        expandPasteTimerRef.current = null;
      }
    };
  }, []);
  useEffect(() => {
    if (!showExpandPasteHint) return;
    const targetId = lastCollapsedPasteIdRef.current;
    if (targetId === null || !parseReferences(liveInputRef.current).some(r => r.id === targetId)) {
      clearExpandPasteHint();
    }
  }, [input, showExpandPasteHint, clearExpandPasteHint, liveInputRef]);

  // #147 (2.1.326): capture cursor anchor synchronously when async image read starts
  // so typing right after pasting doesn't split the word with `[Image #N]`.
  const imagePasteAnchorRef = useRef<{
    before: string;
    after: string;
    followsPill: boolean;
  } | null>(null);
  const captureImagePasteAnchor = useCallback(() => {
    const live = liveInputRef.current;
    const off = cursorOffsetRef.current;
    imagePasteAnchorRef.current = {
      before: live.slice(0, off),
      after: live.slice(off),
      followsPill: pendingSpaceAfterPillRef.current,
    };
  }, [liveInputRef, cursorOffsetRef]);
  useEffect(() => subscribeImageReadStart(captureImagePasteAnchor), [captureImagePasteAnchor]);

  const insertTextAtCursor = useCallback(
    function insertTextAtCursor(text: string) {
      // densable 2.1.211 N1: Kt(Ct.current, ze.current, ht.current); splice via
      // live refs so multi-image paste / same-tick insert sees dual-written map
      // and prior pill text, not the render-time closure snapshot.
      const currentInput = liveInputRef.current;
      const currentOffset = cursorOffsetRef.current;
      // Official 2.1.348 (#452): record an immediate discrete undo boundary
      // before inserting pasted/yanked text so Ctrl+_ undoes only the paste
      // and never erases preceding typed text.
      pushToBuffer(currentInput, currentOffset, pastedContentsRef.current, { immediate: true });

      // Official 2.1.348 (#455): inserting a newline or whitespace after a pasted
      // image disarms the pending lazy space so the next line never gains a stray space.
      if (/^\s/.test(text)) {
        pendingSpaceAfterPillRef.current = false;
      }
      const { newInput, newOffset } = computeNfcInsertResult(currentInput, currentOffset, text);
      // Official 2.1.328 (`OX.insertText` @583150..583550): mark keepsFullText
      // synchronously BEFORE useMaybeTruncateInput runs when cursor insert >10k.
      noteUserEditForTruncation(newInput, keepsFullTextRef);
      // Paste / N1 does not go through onChange, so footerSelection (e.g. "2 shells"
      // tasks pill) would stay set: TextInput focus=false and Enter maps to
      // footer:openSelected → bashes dialog, pill left in the box ("吞"). Clear
      // footer so Chat context + chat:submit own the next Enter.
      setAppState(prev =>
        prev.footerSelection === null ? prev : { ...prev, footerSelection: null, idleTeammatesExpanded: false },
      );
      trackAndSetInput(newInput);
      // densable UG on typed insert: stamp slashNameOnly gaps when slash/ultraplan.
      const modeStr = vimModeRef.current as string;
      const visual = modeStr === 'VISUAL' || modeStr === 'VISUAL LINE';
      const stamped = stampSlashNameOnlyPastedGaps(pastedContentsRef.current, newInput, visual);
      if (stamped !== pastedContentsRef.current) {
        setPastedContents(stamped);
        pastedContentsRef.current = stamped;
      }
      cursorOffsetRef.current = newOffset;
      setCursorOffset(newOffset);
    },
    [
      liveInputRef,
      cursorOffsetRef,
      pastedContentsRef,
      keepsFullTextRef,
      vimModeRef,
      pushToBuffer,
      setAppState,
      trackAndSetInput,
      setPastedContents,
      setCursorOffset,
    ],
  );

  const onImagePaste = useCallback(
    (image: string, mediaType?: string, filename?: string, dimensions?: ImageDimensions, sourcePath?: string) => {
      logEvent('tengu_paste_image', {});
      clearExpandPasteHint();
      onModeChangeRef.current('prompt');

      const pasteId = allocatePasteId();

      const newContent: PastedContent = {
        id: pasteId,
        type: 'image',
        content: image,
        mediaType: mediaType || 'image/png', // default to PNG if not provided
        filename: filename || 'Pasted image',
        dimensions,
        sourcePath,
      };

      // densable 2.1.211 qie: k(setState) AND ht.current={...ht.current,[id]:U1}
      // Dual-write + insert BEFORE cacheImagePath: setAppState can re-render with
      // still-empty parent pastedContents; liveInputRef must already hold the pill
      // so the dual-write merge keeps the entry (stillReferenced).
      setPastedContents(prev => ({ ...prev, [pasteId]: newContent }));
      pastedContentsRef.current = {
        ...pastedContentsRef.current,
        [pasteId]: newContent,
      };

      // #147 (2.1.326, official Bje): if user typed while async image read ran,
      // insert `[Image #N]` at the saved anchor (before the typed word) instead of
      // splitting the middle of the word being typed.
      const anchor = imagePasteAnchorRef.current;
      imagePasteAnchorRef.current = null;
      const liveVal = liveInputRef.current;
      const refText = formatImageRef(pasteId);
      if (
        anchor &&
        liveVal.length > anchor.before.length + anchor.after.length &&
        liveVal.startsWith(anchor.before) &&
        liveVal.endsWith(anchor.after)
      ) {
        const typedDuringRead = liveVal.slice(anchor.before.length, liveVal.length - anchor.after.length);
        const prefix = anchor.followsPill ? ' ' : '';
        const suffix = typedDuringRead.length > 0 && !/^\s/.test(typedDuringRead) ? ' ' : '';
        const insertion = prefix + refText + suffix;
        const nextValue = anchor.before + insertion + typedDuringRead + anchor.after;
        const nextCursor = cursorOffsetRef.current + insertion.length;
        pushToBuffer(liveVal, cursorOffsetRef.current, pastedContentsRef.current, { immediate: true });
        trackAndSetInput(nextValue, undefined, { kind: 'composer' });
        liveInputRef.current = nextValue;
        cursorOffsetRef.current = nextCursor;
        setCursorOffset(nextCursor);
        pendingSpaceAfterPillRef.current = false;
      } else {
        // Multi-image paste calls onImagePaste in a loop. If the ref is already
        // armed, the previous pill's lazy space fires now (before this pill)
        // rather than being lost. densable: pK=Cs.current?" ":""; N1(pK+Tmo(id))
        const prefix = pendingSpaceAfterPillRef.current ? ' ' : '';
        insertTextAtCursor(prefix + refText);
        pendingSpaceAfterPillRef.current = true;
      }

      // densable Cct/wct: stamp AppState.storedImagePaths so [Image #N] is clickable
      cacheImagePath(newContent, setAppState);

      // Store image to disk in background (re-stamps path after write)
      void storeImage(newContent, setAppState);
    },
    [
      clearExpandPasteHint,
      onModeChangeRef,
      allocatePasteId,
      setPastedContents,
      pastedContentsRef,
      liveInputRef,
      cursorOffsetRef,
      pushToBuffer,
      trackAndSetInput,
      setCursorOffset,
      insertTextAtCursor,
      setAppState,
    ],
  );

  // densable 2.1.211 OSe + #147 (2.1.326): prune orphaned pastes (stashing them
  // in removedPastedContentsRef with an LRU cap) and restore any stashed paste
  // whose pill was yanked back into the buffer (e.g. Ctrl+Y after Ctrl+U/Ctrl+W).
  const hasTrackablePaste = useMemo(() => Object.values(pastedContents).some(isTrackablePaste), [pastedContents]);
  useEffect(() => {
    const liveText = liveInputRef.current;
    const referencedIds = new Set(parseReferences(liveText).map(r => r.id));

    // #147: restore any yanked-back placeholder from removedPastedContentsRef
    const restoredEntries: Record<number, PastedContent> = {};
    let hasRestored = false;
    for (const id of referencedIds) {
      if (!pastedContentsRef.current[id] && removedPastedContentsRef.current[id]) {
        restoredEntries[id] = removedPastedContentsRef.current[id]!;
        delete removedPastedContentsRef.current[id];
        const orderIdx = removedPastedContentsOrderRef.current.indexOf(id);
        if (orderIdx !== -1) {
          removedPastedContentsOrderRef.current.splice(orderIdx, 1);
        }
        hasRestored = true;
      }
    }
    if (hasRestored) {
      pastedContentsRef.current = {
        ...pastedContentsRef.current,
        ...restoredEntries,
      };
      setPastedContents(prev => ({ ...prev, ...restoredEntries }));
      return;
    }

    if (!hasTrackablePaste) return;
    const stashOrphaned = (item: PastedContent): void => {
      const order = removedPastedContentsOrderRef.current;
      const existingIdx = order.indexOf(item.id);
      if (existingIdx !== -1) {
        order.splice(existingIdx, 1);
      }
      removedPastedContentsRef.current[item.id] = item;
      order.push(item.id);
      while (order.length > MAX_REMOVED_PASTED_CONTENTS) {
        const oldestId = order.shift();
        if (oldestId !== undefined) {
          delete removedPastedContentsRef.current[oldestId];
        }
      }
    };
    const isOrphaned = (c: PastedContent): boolean => {
      if (c.type === 'text' && c.inline) {
        const variants = inlinePasteVariants(c.content);
        const stillPresent =
          variants.some(v => liveText.includes(v)) || variants.some(v => matchesWithCombiningMarks(liveText, v));
        return !stillPresent;
      }
      return isTrackablePaste(c) && !referencedIds.has(c.id);
    };
    const syncOrphaned = Object.values(pastedContentsRef.current).filter(isOrphaned);
    if (syncOrphaned.length > 0) {
      const nextRef = { ...pastedContentsRef.current };
      for (const item of syncOrphaned) {
        stashOrphaned(item);
        delete nextRef[item.id];
      }
      pastedContentsRef.current = nextRef;
    }
    setPastedContents(prev => {
      const orphaned = Object.values(prev).filter(isOrphaned);
      if (orphaned.length === 0) return prev;
      const next = { ...prev };
      for (const item of orphaned) {
        stashOrphaned(item);
        delete next[item.id];
      }
      pastedContentsRef.current = next;
      return next;
    });
  }, [input, hasTrackablePaste, setPastedContents, liveInputRef, pastedContentsRef]);

  const onTextPaste = useCallback(
    (rawText: string) => {
      const prevCollapsedPasteId = lastCollapsedPasteIdRef.current;
      const hadExpandPasteHint = prevCollapsedPasteId !== null || showExpandPasteHint;
      if (hadExpandPasteHint) {
        clearExpandPasteHint();
      }
      pendingSpaceAfterPillRef.current = false;
      // Clean up pasted text - strip ANSI escape codes and normalize line endings and tabs
      let text = stripAnsi(rawText)
        .replace(/\r\n|\r/g, '\n')
        .replaceAll('\t', '    ');

      // Match typed/auto-suggest: `!cmd` pasted into empty input enters bash mode.
      let effectiveMode: PromptInputMode = mode;
      if (input.length === 0) {
        const pastedMode = getModeFromInput(text);
        if (pastedMode !== 'prompt') {
          onModeChange(pastedMode);
          effectiveMode = pastedMode;
          text = getValueFromInput(text);
        }
      } else if (mode === 'bash' && getModeFromInput(text) === 'bash') {
        // Official 2.1.337 (#316): when re-pasting a long `!cmd` to expand its
        // collapsed placeholder, strip the leading `!` so the content comparison
        // matches the stored bash paste and expands in place instead of appending
        // a duplicate `!` command that would execute twice.
        const candidateStripped = getValueFromInput(text);
        const dedentedCandidate = dedentShellModePaste(candidateStripped);
        if (
          prevCollapsedPasteId !== null &&
          pastedContentsRef.current[prevCollapsedPasteId]?.type === 'text' &&
          (pastedContentsRef.current[prevCollapsedPasteId]?.content === candidateStripped ||
            pastedContentsRef.current[prevCollapsedPasteId]?.content === dedentedCandidate)
        ) {
          text = pastedContentsRef.current[prevCollapsedPasteId]!.content;
        }
      }

      // Official 2.1.337 (#315): strip copied left margin from multi-line shell pastes.
      if (effectiveMode === 'bash') {
        text = dedentShellModePaste(text);
      }

      // Official 2.1.337 (#394): mark pasted single digits so above-prompt number
      // shortcuts ignore pasted digits and keep them as text in the prompt.
      notePromptDigitOrigin('pasted', text);

      // Official 2.1.328 (`KS` @320743337): "paste again to expand" replaces the
      // just-inserted collapsed placeholder with its full text. In fullscreen
      // (`maxVisibleLines !== undefined`), mark `keepsFullText` when expanding past 10k.
      if (
        prevCollapsedPasteId !== null &&
        pastedContentsRef.current[prevCollapsedPasteId]?.type === 'text' &&
        pastedContentsRef.current[prevCollapsedPasteId]?.content === text
      ) {
        const liveValue = liveInputRef.current;
        const ref = parseReferences(liveValue).find(r => r.id === prevCollapsedPasteId);
        if (ref) {
          const expanded = liveValue.slice(0, ref.index) + text + liveValue.slice(ref.index + ref.match.length);
          const nextCursor = ref.index + text.length;
          if (maxVisibleLines !== undefined && expanded.length > TRUNCATE_INPUT_THRESHOLD) {
            keepsFullTextRef.current = true;
          }
          trackAndSetInput(expanded);
          cursorOffsetRef.current = nextCursor;
          setCursorOffset(nextCursor);
          const nextRef = { ...pastedContentsRef.current };
          delete nextRef[prevCollapsedPasteId];
          pastedContentsRef.current = nextRef;
          setPastedContents(prev => {
            const next = { ...prev };
            delete next[prevCollapsedPasteId];
            return next;
          });
          return;
        }
      }

      const numLines = getPastedTextRefNumLines(text);
      // Limit the number of lines to show in the input
      // If the overall layout is too high then Ink will repaint
      // the entire terminal.
      // The actual required height is dependent on the content, this
      // is just an estimate.
      const maxLines = Math.min(rows - 10, 2);

      // Use special handling for long pasted text (>PASTE_THRESHOLD chars)
      // or if it exceeds the number of lines we want to show
      if (text.length > PASTE_THRESHOLD || numLines > maxLines) {
        const pasteId = allocatePasteId();

        const newContent: PastedContent = {
          id: pasteId,
          type: 'text',
          content: text,
        };

        // Same dual-write as onImagePaste: paste+Enter same tick can race parent
        // setState; expandPastedTextRefs would otherwise leave the placeholder bare.
        setPastedContents(prev => ({ ...prev, [pasteId]: newContent }));
        pastedContentsRef.current = {
          ...pastedContentsRef.current,
          [pasteId]: newContent,
        };

        // Official 2.1.328 (`IY` @1006650..1007280): track every collapsed paste
        // unconditionally so paste-again-to-expand works for >10k pastes, while
        // loading, on subsequent pastes, and after the 8s footer hint fades.
        lastCollapsedPasteIdRef.current = pasteId;
        insertTextAtCursor(formatPastedTextRef(pasteId, numLines));
        // #171 (2.1.326): show "paste again to expand" footer hint for expandable
        // pastes (<= 10k) only when idle (!isLoading) and not on a subsequent paste.
        if (!hadExpandPasteHint && !isLoading && text.length <= TRUNCATE_INPUT_THRESHOLD) {
          setShowExpandPasteHint(true);
          if (expandPasteTimerRef.current !== null) {
            clearTimeout(expandPasteTimerRef.current);
          }
          expandPasteTimerRef.current = setTimeout(() => {
            expandPasteTimerRef.current = null;
            setShowExpandPasteHint(false);
          }, 8_000);
        }
      } else {
        // For shorter pastes, just insert the text normally
        insertTextAtCursor(text);
      }
    },
    [
      mode,
      showExpandPasteHint,
      clearExpandPasteHint,
      input.length,
      onModeChange,
      pastedContentsRef,
      liveInputRef,
      cursorOffsetRef,
      maxVisibleLines,
      keepsFullTextRef,
      trackAndSetInput,
      setCursorOffset,
      setPastedContents,
      rows,
      allocatePasteId,
      insertTextAtCursor,
      isLoading,
    ],
  );

  const lazySpaceInputFilter = useCallback(
    (input: string, key: Key): string => {
      // densable o6 @209148750: empty-box `?` is help toggle, not insert.
      // Returning '' makes useTextInput skip insert AND skip live-ref write.
      const vimInsert = !vimEnabled || vimMode === 'INSERT';
      if (
        input === '?' &&
        liveInputRef.current === '' &&
        vimInsert &&
        !key.ctrl &&
        !key.meta &&
        !key.return &&
        !key.escape
      ) {
        logEvent('tengu_help_toggled', {});
        setHelpOpen(v => !v);
        return '';
      }
      if (!pendingSpaceAfterPillRef.current) return input;
      pendingSpaceAfterPillRef.current = false;
      const textBeforeCursor = liveInputRef.current.slice(0, cursorOffsetRef.current);
      if (shouldInsertLazySpaceAfterImagePill(input, key, textBeforeCursor)) {
        return ' ' + input;
      }
      return input;
    },
    [vimEnabled, vimMode, setHelpOpen, liveInputRef, cursorOffsetRef],
  );

  // Handler for chat:imagePaste - paste image from clipboard
  const handleImagePaste = useCallback(() => {
    // Official 2.1.328 #601: do not attach images while in `!` bash mode.
    if (mode === 'bash') return;
    captureImagePasteAnchor();
    void getImageFromClipboard()
      .then(async imageData => {
        if (imageData) {
          onImagePaste(imageData.base64, imageData.mediaType);
          return;
        }
        // Gold 334 `pa` (#90, `chunk-dw9yrgpt.js`): on native Linux, name the
        // missing clipboard package (`wl-clipboard` or `xclip`) when absent.
        const isSSH = env.isSSH();
        const missingPkg = isSSH ? null : await getMissingLinuxClipboardPackage();
        // Windows default binding is alt+v (ctrl+v is system paste); fall back
        // display must match defaultBindings IMAGE_PASTE_KEY, not hardcode ctrl+v.
        const shortcutDisplay = getShortcutDisplay(
          'chat:imagePaste',
          'Chat',
          getPlatform() === 'windows' ? 'alt+v' : 'ctrl+v',
        );
        if (missingPkg) {
          addNotification({
            key: 'no-image-in-clipboard',
            text: `No image read. Install ${missingPkg} to paste images`,
            priority: 'immediate',
            timeoutMs: 5000,
          });
          return;
        }
        const message = isSSH
          ? 'no image over SSH · copy the file over, paste its path'
          : `No image found in clipboard. Use ${shortcutDisplay} to paste images.`;
        addNotification({
          key: 'no-image-in-clipboard',
          text: message,
          priority: 'immediate',
          timeoutMs: isSSH ? 5000 : 1000,
        });
      })
      .catch(() => {
        addNotification({
          key: 'no-image-in-clipboard',
          text: "Couldn't read an image from the clipboard",
          priority: 'immediate',
          timeoutMs: 3000,
        });
      });
  }, [mode, captureImagePasteAnchor, addNotification, onImagePaste]);

  return {
    removedPastedContentsRef,
    removedPastedContentsOrderRef,
    showExpandPasteHint,
    clearExpandPasteHint,
    insertTextAtCursor,
    onImagePaste,
    onTextPaste,
    lazySpaceInputFilter,
    handleImagePaste,
  };
}

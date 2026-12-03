import { feature } from 'bun:bundle';
import * as React from 'react';
import { useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { useNotifications } from '../context/notifications.js';
import { useIsModalOverlayActive } from '../context/overlayContext.js';
import { useGetVoiceState, useSetVoiceState, useVoiceState } from '../context/voice.js';
import { KeyboardEvent, useInput } from '@anthropic/ink';
// backward-compat bridge until REPL wires handleKeyDown to <Box onKeyDown>
import { useOptionalKeybindingContext } from '../keybindings/KeybindingContext.js';
import { keystrokesEqual } from '../keybindings/resolver.js';
import type { ParsedKeystroke } from '../keybindings/types.js';
import { AppStoreContext, useOptionalAppState } from '../state/AppState.js';
import { normalizeFullWidthSpace } from '../utils/stringUtils.js';
import { useVoiceEnabled } from './useVoiceEnabled.js';
import type { VoiceMode } from './useVoice.js';

// Dead code elimination: conditional import for voice input hook.
/* eslint-disable @typescript-eslint/no-require-imports */
// Capture the module namespace, not the function: spyOn() mutates the module
// object, so `voiceNs.useVoice(...)` resolves to the spy even if this module
// was loaded before the spy was installed (test ordering independence).
const voiceNs: { useVoice: typeof import('./useVoice.js').useVoice } = feature('VOICE_MODE')
  ? require('./useVoice.js')
  : {
      useVoice: ({ enabled: _e }: { onTranscript: (t: string, keptUnsent?: boolean) => void; enabled: boolean }) => ({
        state: 'idle' as const,
        handleKeyEvent: (_fallbackMs?: number) => {},
        cancelRecording: () => {},
        finishTapOutOfReach: (_terminalDetached: boolean) => {},
        finishTapWithTextGone: (_submitted: boolean) => {},
      }),
    };
/* eslint-enable @typescript-eslint/no-require-imports */

// Maximum gap (ms) between key presses to count as held (auto-repeat).
// Terminal auto-repeat fires every 30-80ms; 120ms covers jitter while
// excluding normal typing speed (100-300ms between keystrokes).
const RAPID_KEY_GAP_MS = 120;
// Official 2.1.333 #242 (`qn = 20` in `kr`): tail delay for two-stage stall-resilient
// warmup reset timer so a brief CLI pause does not cancel key-hold activation.
export const RAPID_KEY_GAP_STALL_TAIL_MS = 20;

const VOICE_AUTO_STOP_NOTIFICATION_KEY = 'voice-auto-stop';
const VOICE_KEPT_TEXT_NOTIFICATION_KEY = 'voice-kept-text';

/**
 * Official 2.1.333 #243 (`Te = !X && o.mode !== "bash" && (Ce === "tap" || Ee)`):
 * Never auto-submit dictated text in `!` (bash) mode, or when tap-mode kept text unsent.
 */
export function shouldAutoSubmitVoiceTranscript(params: {
  keptUnsent: boolean;
  promptMode?: string;
  voiceMode: VoiceMode;
  autoSubmit: boolean;
  transcript: string;
}): boolean {
  if (params.keptUnsent) return false;
  if (params.promptMode === 'bash') return false;
  if (params.voiceMode !== 'tap' && !params.autoSubmit) return false;
  const wordCount = params.transcript.trim().split(/\s+/).filter(Boolean).length;
  return wordCount >= 3;
}

/**
 * Official 2.1.334 #465 + 2.1.333 #242 (`fmn` `D` + `te`):
 * Check whether a trailing tail appended to `lastSetInput` during `'processing'`
 * consists solely of stray hold-key presses (e.g. Space or full-width Space pressed
 * while "Transcribing…" was showing), so final words are preserved instead of dropped.
 */
export function isOnlyStrayHoldKeyTail(tail: string, strayKey: string | null): boolean {
  if (strayKey === null || tail === '') return false;
  const normalized = strayKey === ' ' ? normalizeFullWidthSpace(tail) : tail;
  return normalized === strayKey.repeat(normalized.length);
}

/**
 * Pure transcript insertion helper matching gold `fmn` `te` (#37, #242, #465).
 * Returns `null` when user genuinely edited/submitted input (diverged).
 */
export function resolveVoiceTranscriptInsertion(params: {
  currentInput: string;
  lastSetInput: string | null;
  prefix: string;
  suffix: string;
  text: string;
  strayKey: string | null;
}): { newInput: string; cursorPos: number; nextPrefix: string; strayTail: string } | null {
  const { currentInput, lastSetInput, prefix, suffix, text, strayKey } = params;
  const expected = lastSetInput ?? '';
  const strayTail = currentInput.startsWith(expected) ? currentInput.slice(expected.length) : '';
  if (
    currentInput !== lastSetInput &&
    !(suffix === '' && currentInput.startsWith(expected) && isOnlyStrayHoldKeyTail(strayTail, strayKey))
  ) {
    return null;
  }
  const needsSpace = prefix.length > 0 && !/\s$/.test(prefix) && text.length > 0;
  const needsTrailingSpace = suffix.length > 0 && !/^\s/.test(suffix) && text.length > 0;
  const leadingSpace = needsSpace ? ' ' : '';
  const trailingSpace = needsTrailingSpace ? ' ' : '';
  const core = prefix + leadingSpace + text + trailingSpace + suffix;
  const coreCursor = prefix.length + leadingSpace.length + text.length;
  return {
    newInput: core + strayTail,
    cursorPos: coreCursor + strayTail.length,
    nextPrefix: prefix + leadingSpace + text,
    strayTail,
  };
}

/**
 * Official 2.1.333 #242 (`kr`): two-stage timeout that survives a brief CLI event-loop
 * pause by yielding one short tail tick before firing.
 */
export function scheduleStallResilientResetTimer(
  onFire: () => void,
  gapMs = RAPID_KEY_GAP_MS,
  tailMs = RAPID_KEY_GAP_STALL_TAIL_MS,
): () => void {
  const deadline = Date.now() + gapMs;
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(
    () => {
      const remaining = Math.max(1, Math.min(tailMs, deadline - Date.now()));
      timer = setTimeout(() => {
        timer = null;
        onFire();
      }, remaining);
    },
    Math.max(1, gapMs - tailMs),
  );
  return () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

// Fallback (ms) for modifier-combo first-press activation. Must match
// FIRST_PRESS_FALLBACK_MS in useVoice.ts. Covers the max OS initial
// key-repeat delay (~2s on macOS with slider at "Long") so holding a
// modifier combo doesn't fragment into two sessions when the first
// auto-repeat arrives after the default 600ms REPEAT_FALLBACK_MS.
const MODIFIER_FIRST_PRESS_FALLBACK_MS = 2000;

// Number of rapid consecutive key events required to activate voice.
// Only applies to bare-char bindings (space, v, etc.) where a single press
// could be normal typing. Modifier combos activate on the first press.
const HOLD_THRESHOLD = 5;

// Number of rapid key events to start showing warmup feedback.
const WARMUP_THRESHOLD = 2;

// Official 2.1.334 (`chunk-a0wpwaxa.js` `gr = 2000`, `jn = 700`): tap-mode
// cooldown windows so accidental double-taps right after stopping do not
// immediately restart recording.
const TAP_COOLDOWN_MS = 2000;
const TAP_SHORT_COOLDOWN_MS = 700;

// Match a KeyboardEvent against a ParsedKeystroke. Replaces the legacy
// matchesKeystroke(input, Key, ...) path which assumed useInput's raw
// `input` arg — KeyboardEvent.key holds normalized names (e.g. 'space',
// 'f9') that getKeyName() didn't handle, so modifier combos and f-keys
// silently failed to match after the onKeyDown migration (#23524).
function matchesKeyboardEvent(e: KeyboardEvent, target: ParsedKeystroke): boolean {
  // KeyboardEvent stores key names; ParsedKeystroke stores ' ' for space
  // and 'enter' for return (see parser.ts case 'space'/'return').
  const key = e.key === 'space' ? ' ' : e.key === 'return' ? 'enter' : e.key.toLowerCase();
  if (key !== target.key) return false;
  if (e.ctrl !== target.ctrl) return false;
  if (e.shift !== target.shift) return false;
  // KeyboardEvent.meta folds alt|option (terminal limitation — esc-prefix);
  // ParsedKeystroke has both alt and meta as aliases for the same thing.
  if (e.meta !== (target.alt || target.meta)) return false;
  if (e.superKey !== target.super) return false;
  return true;
}

// Hardcoded default for when there's no KeybindingProvider at all (e.g.
// headless/test contexts). NOT used when the provider exists and the
// lookup returns null — that means the user null-unbound or reassigned
// space, and falling back to space would pick a dead or conflicting key.
const DEFAULT_VOICE_KEYSTROKE: ParsedKeystroke = {
  key: ' ',
  ctrl: false,
  alt: false,
  shift: false,
  meta: false,
  super: false,
};

type InsertTextHandle = {
  insert: (text: string) => void;
  setInputWithCursor: (value: string, cursor: number) => void;
  cursorOffset: number;
};

type UseVoiceIntegrationArgs = {
  /** densable setValueRaw — string write only (no typedIntoEmpty / active latch). */
  setInputValueRaw: (value: string) => void;
  inputValueRef: React.RefObject<string>;
  insertTextRef: React.RefObject<InsertTextHandle | null>;
  /** Subscribe to prompt input value changes (gold `composer.subscribe`). */
  subscribeInput?: (listener: (value: string) => void) => () => void;
  mode?: string;
  isActive?: boolean;
  onAutoSubmit?: (text: string) => boolean | undefined;
};

type InterimRange = { start: number; end: number };

type StripOpts = {
  // Which char to strip (the configured hold key). Defaults to space.
  char?: string;
  // Capture the voice prefix/suffix anchor at the stripped position.
  anchor?: boolean;
  // Minimum trailing count to leave behind — prevents stripping the
  // intentional warmup chars when defensively cleaning up leaks.
  floor?: number;
};

type UseVoiceIntegrationResult = {
  // Returns the number of trailing chars remaining after stripping.
  stripTrailing: (maxStrip: number, opts?: StripOpts) => number;
  // Undo the gap space and reset anchor refs after a failed voice activation.
  resetAnchor: () => void;
  handleKeyEvent: (fallbackMs?: number) => void;
  cancelRecording: () => void;
  noteStrayKey: (char: string | null) => void;
  canResumeTap: () => boolean;
  finishTapWithTextGone: (submitted: boolean) => void;
  interimRange: InterimRange | null;
};

export function useVoiceIntegration(args: UseVoiceIntegrationArgs): UseVoiceIntegrationResult {
  return useVoiceIntegrationCore(args, feature('VOICE_MODE') ? true : false, voiceNs.useVoice);
}

export function useVoiceIntegrationCore(
  {
    setInputValueRaw,
    inputValueRef,
    insertTextRef,
    subscribeInput,
    mode,
    isActive = true,
    onAutoSubmit,
  }: UseVoiceIntegrationArgs,
  voiceFeatureEnabled: boolean,
  useVoiceImpl: typeof import('./useVoice.js').useVoice = voiceNs.useVoice,
): UseVoiceIntegrationResult {
  const { addNotification, removeNotification } = useNotifications();
  const isModalOverlayActive = useIsModalOverlayActive();

  // Tracks the input content before/after the cursor when voice starts,
  // so interim transcripts can be inserted at the cursor position without
  // clobbering surrounding user text.
  const voicePrefixRef = useRef<string | null>(null);
  const voiceSuffixRef = useRef<string>('');
  const lastSetInputRef = useRef<string | null>(null);
  // Official 2.1.332 #115/#116: tracks tap-mode kept unsent text so the next tap
  // appends to it, and stray key pressed during 'processing' (#465/#242).
  const keptTapInputRef = useRef<string | null>(null);
  const keptTapActiveRef = useRef(false);
  const strayKeyRef = useRef<string | null>(null);

  const noteStrayKey = useCallback((char: string | null) => {
    strayKeyRef.current = char;
  }, []);

  const clearAutoStopNotifications = useCallback(() => {
    removeNotification(VOICE_KEPT_TEXT_NOTIFICATION_KEY);
    removeNotification(VOICE_AUTO_STOP_NOTIFICATION_KEY);
  }, [removeNotification]);

  // Strip trailing hold-key chars (and optionally capture the voice
  // anchor). Called during warmup (to clean up chars that leaked past
  // stopImmediatePropagation — listener order is not guaranteed) and
  // on activation (with anchor=true to capture the prefix/suffix around
  // the cursor for interim transcript placement). The caller passes the
  // exact count it expects to strip so pre-existing chars at the
  // boundary are preserved (e.g. the "v" in "hav" when hold-key is "v").
  // The floor option sets a minimum trailing count to leave behind
  // (during warmup this is the count we intentionally let through, so
  // defensive cleanup only removes leaks). Returns the number of
  // trailing chars remaining after stripping. When nothing changes, no
  // state update is performed.
  const stripTrailing = useCallback(
    (maxStrip: number, { char = ' ', anchor = false, floor = 0 }: StripOpts = {}) => {
      const prev = inputValueRef.current;
      const offset = insertTextRef.current?.cursorOffset ?? prev.length;
      const beforeCursor = prev.slice(0, offset);
      const afterCursor = prev.slice(offset);
      // When the hold key is space, also count full-width spaces (U+3000)
      // that a CJK IME may have inserted for the same physical key.
      // U+3000 is BMP single-code-unit so indices align with beforeCursor.
      const scan = char === ' ' ? normalizeFullWidthSpace(beforeCursor) : beforeCursor;
      let trailing = 0;
      while (trailing < scan.length && scan[scan.length - 1 - trailing] === char) {
        trailing++;
      }
      const stripCount = Math.max(0, Math.min(trailing - floor, maxStrip));
      const remaining = trailing - stripCount;
      const stripped = beforeCursor.slice(0, beforeCursor.length - stripCount);
      // When anchoring with a non-space suffix, insert a gap space so the
      // waveform cursor sits on the gap instead of covering the first
      // suffix letter. The interim transcript effect maintains this same
      // structure (prefix + leading + interim + trailing + suffix), so
      // the gap is seamless once transcript text arrives.
      // Always overwrite on anchor — if a prior activation failed to start
      // voice (voiceState stayed 'idle'), the cleanup effect didn't fire and
      // the old anchor is stale. anchor=true is only passed on the single
      // activation call, never during recording, so overwrite is safe.
      let gap = '';
      if (anchor) {
        voicePrefixRef.current = stripped;
        voiceSuffixRef.current = afterCursor;
        if (afterCursor.length > 0 && !/^\s/.test(afterCursor)) {
          gap = ' ';
        }
      }
      const newValue = stripped + gap + afterCursor;
      if (anchor || lastSetInputRef.current === prev) lastSetInputRef.current = newValue;
      if (newValue === prev && stripCount === 0) return remaining;
      if (insertTextRef.current) {
        insertTextRef.current.setInputWithCursor(newValue, stripped.length);
      } else {
        setInputValueRaw(newValue);
      }
      return remaining;
    },
    [setInputValueRaw, inputValueRef, insertTextRef],
  );

  // Undo the gap space inserted by stripTrailing(..., {anchor:true}) and
  // reset the voice prefix/suffix refs. Called when voice activation fails
  // (voiceState stays 'idle' after voiceHandleKeyEvent), so the cleanup
  // effect (voiceState useEffect below) — which only fires on voiceState transitions — can't
  // reach the stale anchor. Without this, the gap space and stale refs
  // persist in the input.
  const resetAnchor = useCallback(() => {
    const prefix = voicePrefixRef.current;
    if (prefix === null) return;
    const suffix = voiceSuffixRef.current;
    voicePrefixRef.current = null;
    voiceSuffixRef.current = '';
    if (inputValueRef.current !== lastSetInputRef.current) return;
    const restored = prefix + suffix;
    if (insertTextRef.current) {
      insertTextRef.current.setInputWithCursor(restored, prefix.length);
    } else {
      setInputValueRaw(restored);
    }
    keptTapActiveRef.current = false;
  }, [setInputValueRaw, inputValueRef, insertTextRef]);

  // Voice state selectors. useVoiceEnabled = user intent (settings) +
  // auth + GB kill-switch, with the auth half memoized on authVersion so
  // render loops never hit a cold keychain spawn.
  const voiceEnabledRaw = useVoiceEnabled();
  const voiceEnabled = voiceFeatureEnabled ? voiceEnabledRaw : false;
  const voiceStateRaw = useVoiceState(s => s.voiceState);
  const voiceState = voiceFeatureEnabled ? voiceStateRaw : ('idle' as const);
  const voiceInterimTranscriptRaw = useVoiceState(s => s.voiceInterimTranscript);
  const voiceInterimTranscript = voiceFeatureEnabled ? voiceInterimTranscriptRaw : '';

  const voiceMode = useOptionalAppState<VoiceMode>(s => (s.settings.voice?.mode === 'tap' ? 'tap' : 'hold'), 'hold');
  const voiceAutoSubmit = useOptionalAppState(s => s.settings.voice?.autoSubmit === true, false);

  // Set the voice anchor for focus mode (where recording starts via terminal
  // focus, not key hold). Key-hold sets the anchor in stripTrailing.
  useEffect(() => {
    if (!voiceFeatureEnabled) return;
    if (voiceState === 'recording' && voicePrefixRef.current === null) {
      const input = inputValueRef.current;
      const offset = insertTextRef.current?.cursorOffset ?? input.length;
      voicePrefixRef.current = input.slice(0, offset);
      voiceSuffixRef.current = input.slice(offset);
      lastSetInputRef.current = input;
    }
    if (voiceState === 'recording') {
      clearAutoStopNotifications();
    }
    if (voiceState === 'idle') {
      voicePrefixRef.current = null;
      voiceSuffixRef.current = '';
      lastSetInputRef.current = null;
      if (
        voiceMode === 'tap' &&
        strayKeyRef.current === ' ' &&
        isOnlyStrayHoldKeyTail(inputValueRef.current, strayKeyRef.current)
      ) {
        if (insertTextRef.current) {
          insertTextRef.current.setInputWithCursor('', 0);
        } else {
          setInputValueRaw('');
        }
      }
      strayKeyRef.current = null;
    }
  }, [
    voiceFeatureEnabled,
    voiceState,
    voiceMode,
    inputValueRef,
    insertTextRef,
    setInputValueRaw,
    clearAutoStopNotifications,
  ]);

  // Live-update the prompt input with the interim transcript as voice
  // transcribes speech. The prefix (user-typed text before the cursor) is
  // preserved and the transcript is inserted between prefix and suffix.
  useEffect(() => {
    if (!voiceFeatureEnabled) return;
    if (voicePrefixRef.current === null) return;
    const prefix = voicePrefixRef.current;
    const suffix = voiceSuffixRef.current;
    // Submit race: if the input isn't what this hook last set it to, the
    // user submitted (clearing it) or edited it. voicePrefixRef is only
    // cleared on voiceState→idle, so it's still set during the 'processing'
    // window between CloseStream and WS close — this catches refined
    // TranscriptText arriving then and re-filling a cleared input.
    if (inputValueRef.current !== lastSetInputRef.current) return;
    const needsSpace = prefix.length > 0 && !/\s$/.test(prefix) && voiceInterimTranscript.length > 0;
    // Don't gate on voiceInterimTranscript.length -- when interim clears to ''
    // after handleVoiceTranscript sets the final text, the trailing space
    // between prefix and suffix must still be preserved.
    const needsTrailingSpace = suffix.length > 0 && !/^\s/.test(suffix);
    const leadingSpace = needsSpace ? ' ' : '';
    const trailingSpace = needsTrailingSpace ? ' ' : '';
    const newValue = prefix + leadingSpace + voiceInterimTranscript + trailingSpace + suffix;
    // Position cursor after the transcribed text (before suffix)
    const cursorPos = prefix.length + leadingSpace.length + voiceInterimTranscript.length;
    lastSetInputRef.current = newValue;
    if (insertTextRef.current) {
      insertTextRef.current.setInputWithCursor(newValue, cursorPos);
    } else {
      setInputValueRaw(newValue);
    }
  }, [voiceFeatureEnabled, voiceInterimTranscript, setInputValueRaw, inputValueRef, insertTextRef]);

  const handleVoiceTranscript = useCallback(
    (text: string, keptUnsent = false) => {
      if (!voiceFeatureEnabled) return;
      const prefix = voicePrefixRef.current;
      // No voice anchor — voice was reset (or never started). Nothing to do.
      if (prefix === null) return;
      const suffix = voiceSuffixRef.current;
      // Official 2.1.334 #465 + #242: accept trailing stray hold-key presses
      // typed during 'processing' ("Transcribing…") instead of dropping words.
      const resolved = resolveVoiceTranscriptInsertion({
        currentInput: inputValueRef.current,
        lastSetInput: lastSetInputRef.current,
        prefix,
        suffix,
        text,
        strayKey: strayKeyRef.current,
      });
      if (!resolved) return;
      lastSetInputRef.current = resolved.newInput;
      if (insertTextRef.current) {
        insertTextRef.current.setInputWithCursor(resolved.newInput, resolved.cursorPos);
      } else {
        setInputValueRaw(resolved.newInput);
      }
      keptTapInputRef.current = keptUnsent ? resolved.newInput : null;
      keptTapActiveRef.current = keptUnsent;
      // Update the prefix to include this chunk so focus/tap mode can continue
      // appending subsequent transcripts after it.
      voicePrefixRef.current = resolved.nextPrefix;
      if (voiceMode !== 'tap' && resolved.strayTail !== '') return;
      // Official 2.1.333 #243: never auto-submit in '!' (bash) mode.
      if (
        onAutoSubmit &&
        shouldAutoSubmitVoiceTranscript({
          keptUnsent,
          promptMode: mode,
          voiceMode,
          autoSubmit: voiceAutoSubmit,
          transcript: text,
        })
      ) {
        onAutoSubmit(resolved.newInput.slice(0, resolved.newInput.length - resolved.strayTail.length));
      }
    },
    [
      voiceFeatureEnabled,
      setInputValueRaw,
      inputValueRef,
      insertTextRef,
      voiceMode,
      voiceAutoSubmit,
      mode,
      onAutoSubmit,
    ],
  );

  const voice = useVoiceImpl({
    onTranscript: handleVoiceTranscript,
    onError: (message: string) => {
      addNotification({
        key: 'voice-error',
        text: message,
        color: 'error',
        priority: 'immediate',
        timeoutMs: 10_000,
      });
    },
    onAutoStop: (notice: string) => {
      const kept = inputValueRef.current === keptTapInputRef.current && keptTapInputRef.current !== null;
      const notif = {
        key: VOICE_AUTO_STOP_NOTIFICATION_KEY,
        text: kept ? `text kept, Enter to send · ${notice}` : notice,
        color: 'warning' as const,
        priority: 'immediate' as const,
        timeoutMs: 10_000,
      };
      addNotification(notif);
      if (kept) {
        addNotification({
          ...notif,
          key: VOICE_KEPT_TEXT_NOTIFICATION_KEY,
          priority: 'medium',
          timeoutMs: 2147483647,
        });
      }
    },
    enabled: voiceEnabled,
    focusMode: false,
    mode: voiceMode,
  });

  useEffect(() => clearAutoStopNotifications, [clearAutoStopNotifications]);

  // Official 2.1.332 #116: stop tap-mode dictation with reason if a panel covers the prompt.
  useEffect(() => {
    if (!voiceFeatureEnabled) return;
    if ((!isActive || isModalOverlayActive) && voiceState === 'recording') {
      voice.finishTapOutOfReach(false);
    }
  }, [voiceFeatureEnabled, isActive, isModalOverlayActive, voiceState, voice]);

  // Official 2.1.334 (`chunk-a0wpwaxa.js` `fmn`): observe input changes so
  // editing/submitting clears kept tap state & auto-stop notices and stops
  // active tap recording via finishTapWithTextGone(val === '').
  const { finishTapWithTextGone } = voice;
  useEffect(() => {
    if (!voiceFeatureEnabled) return;
    if (!subscribeInput) return;
    return subscribeInput(val => {
      if (keptTapInputRef.current !== null && keptTapInputRef.current !== val) {
        keptTapInputRef.current = null;
        clearAutoStopNotifications();
      }
      if (lastSetInputRef.current !== val) {
        finishTapWithTextGone(val === '');
      }
    });
  }, [voiceFeatureEnabled, subscribeInput, finishTapWithTextGone, clearAutoStopNotifications]);

  const canResumeTap = useCallback(
    () =>
      keptTapActiveRef.current &&
      inputValueRef.current === keptTapInputRef.current &&
      (insertTextRef.current?.cursorOffset ?? inputValueRef.current.length) === inputValueRef.current.length,
    [inputValueRef, insertTextRef],
  );

  // Compute the character range of interim (not-yet-finalized) transcript
  // text in the input value, so the UI can dim it.
  const interimRange = useMemo((): InterimRange | null => {
    if (!voiceFeatureEnabled) return null;
    if (voicePrefixRef.current === null) return null;
    if (voiceInterimTranscript.length === 0) return null;
    const prefix = voicePrefixRef.current;
    const needsSpace = prefix.length > 0 && !/\s$/.test(prefix) && voiceInterimTranscript.length > 0;
    const start = prefix.length + (needsSpace ? 1 : 0);
    const end = start + voiceInterimTranscript.length;
    return { start, end };
  }, [voiceFeatureEnabled, voiceInterimTranscript]);

  return {
    stripTrailing,
    resetAnchor,
    handleKeyEvent: voice.handleKeyEvent,
    cancelRecording: voice.cancelRecording,
    noteStrayKey,
    canResumeTap,
    finishTapWithTextGone: voice.finishTapWithTextGone,
    interimRange,
  };
}

/**
 * Component that handles hold-to-talk voice activation.
 *
 * The activation key is configurable via keybindings (voice:pushToTalk,
 * default: space). Hold detection depends on OS auto-repeat delivering a
 * stream of events at 30-80ms intervals. Two binding types work:
 *
 * **Modifier + letter (meta+k, ctrl+x, alt+v):** Cleanest. Activates on
 * the first press — a modifier combo is unambiguous intent (can't be
 * typed accidentally), so no hold threshold applies. The letter part
 * auto-repeats while held, feeding release detection in useVoice.ts.
 * No flow-through, no stripping.
 *
 * **Bare chars (space, v, x):** Require HOLD_THRESHOLD rapid presses to
 * activate (a single space could be normal typing). The first
 * WARMUP_THRESHOLD presses flow into the input so a single press types
 * normally. Past that, rapid presses are swallowed; on activation the
 * flow-through chars are stripped. Binding "v" doesn't make "v"
 * untypable — normal typing (>120ms between keystrokes) flows through;
 * only rapid auto-repeat from a held key triggers activation.
 *
 * Known broken: modifier+space (NUL → parsed as ctrl+backtick), chords
 * (discrete sequences, no hold). Validation warns on these.
 */
export type VoiceKeybindingHandlerProps = {
  voiceHandleKeyEvent: (fallbackMs?: number) => void;
  voiceCancelRecording?: () => void;
  stripTrailing: (maxStrip: number, opts?: StripOpts) => number;
  resetAnchor: () => void;
  canResumeTap?: () => boolean;
  noteStrayKey?: (char: string | null) => void;
  isActive: boolean;
  isComposerShown?: boolean;
  composerTakesTypedKeys?: boolean;
  getInputValue?: () => string;
  setInputValueWithCursor?: (value: string, cursor: number) => void;
};

export function useVoiceKeybindingHandler(props: VoiceKeybindingHandlerProps): {
  handleKeyDown: (e: KeyboardEvent) => void;
} {
  const voiceEnabledRaw = useVoiceEnabled();
  const voiceEnabled = feature('VOICE_MODE') ? voiceEnabledRaw : false;
  const voiceStateRaw = useVoiceState(s => s.voiceState);
  const voiceState = feature('VOICE_MODE') ? voiceStateRaw : 'idle';
  return useVoiceKeybindingHandlerCore(props, voiceEnabled, voiceState);
}

export function useVoiceKeybindingHandlerCore(
  {
    voiceHandleKeyEvent,
    voiceCancelRecording,
    stripTrailing,
    resetAnchor,
    canResumeTap,
    noteStrayKey,
    isActive,
    isComposerShown = true,
    composerTakesTypedKeys = true,
    getInputValue,
    setInputValueWithCursor,
  }: VoiceKeybindingHandlerProps,
  voiceEnabled: boolean,
  voiceState: 'idle' | 'recording' | 'processing',
): { handleKeyDown: (e: KeyboardEvent) => void } {
  const getVoiceState = useGetVoiceState();
  const setVoiceState = useSetVoiceState();
  const keybindingContext = useOptionalKeybindingContext();
  const isModalOverlayActive = useIsModalOverlayActive();
  const voiceMode = useOptionalAppState<VoiceMode>(s => (s.settings.voice?.mode === 'tap' ? 'tap' : 'hold'), 'hold');
  const appStore = useContext(AppStoreContext);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const isComposerShownRef = useRef(isComposerShown);
  isComposerShownRef.current = isComposerShown;
  const isModalOverlayActiveRef = useRef(isModalOverlayActive);
  isModalOverlayActiveRef.current = isModalOverlayActive;
  const voiceModeRef = useRef(voiceMode);
  voiceModeRef.current = voiceMode;

  // Find the configured key for voice:pushToTalk from keybinding context.
  // Forward iteration with last-wins (matching the resolver): if a later
  // Chat binding overrides the same chord with null or a different
  // action, the voice binding is discarded and null is returned — the
  // user explicitly disabled hold-to-talk via binding override, so
  // don't second-guess them with a fallback. The DEFAULT is only used
  // when there's no provider at all. Context filter is required — space
  // is also bound in Settings/Confirmation/Plugin (select:accept etc.);
  // without the filter those would null out the default.
  const voiceKeystroke = useMemo((): ParsedKeystroke | null => {
    if (!keybindingContext) return DEFAULT_VOICE_KEYSTROKE;
    let result: ParsedKeystroke | null = null;
    for (const binding of keybindingContext.bindings) {
      if (binding.context !== 'Chat') continue;
      if (binding.chord.length !== 1) continue;
      const ks = binding.chord[0];
      if (!ks) continue;
      if (binding.action === 'voice:pushToTalk') {
        result = ks;
      } else if (result !== null && keystrokesEqual(ks, result)) {
        // A later binding overrides this chord (null unbind or reassignment)
        result = null;
      }
    }
    return result;
  }, [keybindingContext]);

  // If the binding is a bare (unmodified) single printable char, terminal
  // auto-repeat may batch N keystrokes into one input event (e.g. "vvv"),
  // and the char flows into the text input — we need flow-through + strip.
  // Modifier combos (meta+k, ctrl+x) also auto-repeat (the letter part
  // repeats) but don't insert text, so they're swallowed from the first
  // press with no stripping needed. matchesKeyboardEvent handles those.
  const bareChar =
    voiceKeystroke !== null &&
    voiceKeystroke.key.length === 1 &&
    !voiceKeystroke.ctrl &&
    !voiceKeystroke.alt &&
    !voiceKeystroke.shift &&
    !voiceKeystroke.meta &&
    !voiceKeystroke.super
      ? voiceKeystroke.key
      : null;

  const rapidCountRef = useRef(0);
  // How many rapid chars we intentionally let through to the text
  // input (the first WARMUP_THRESHOLD). The activation strip removes
  // up to this many + the activation event's potential leak. For the
  // default (space) this is precise — pre-existing trailing spaces are
  // rare. For letter bindings (validation warns) this may over-strip
  // one pre-existing char if the input already ended in the bound
  // letter (e.g. "hav" + hold "v" → "ha"). We don't track that
  // boundary — it's best-effort and the warning says so.
  const charsInInputRef = useRef(0);
  // Trailing-char count remaining after the activation strip — these
  // belong to the user's anchored prefix and must be preserved during
  // recording's defensive leak cleanup.
  const recordingFloorRef = useRef(0);
  // True when the current recording was started by key-hold (not focus).
  // Used to avoid swallowing keypresses during focus-mode recording.
  const isHoldActiveRef = useRef(false);
  const cancelResetTimerRef = useRef<(() => void) | null>(null);
  const lastTapEndRef = useRef(-Infinity);
  const cancelDeferredTapTimerRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      cancelResetTimerRef.current?.();
      cancelResetTimerRef.current = null;
      cancelDeferredTapTimerRef.current?.();
      cancelDeferredTapTimerRef.current = null;
    };
  }, []);

  // Reset hold state as soon as we leave 'recording'. The physical hold
  // ends when key-repeat stops (state → 'processing'); keeping the ref
  // set through 'processing' swallows new space presses the user types
  // while the transcript finalizes.
  // Official 2.1.334 (`chunk-a0wpwaxa.js` `z3t`): only reset isHoldActiveRef
  // and recordingFloorRef here; rapidCountRef & charsInInputRef are owned by
  // resetWarmup so tap-mode stop auto-repeat and hold-mode processing->idle
  // continuity are preserved.
  useEffect(() => {
    if (voiceState !== 'recording') {
      isHoldActiveRef.current = false;
      recordingFloorRef.current = 0;
      setVoiceState(prev => {
        if (!prev.voiceWarmingUp) return prev;
        return { ...prev, voiceWarmingUp: false };
      });
    }
  }, [voiceState, setVoiceState]);

  const resetWarmup = (): void => {
    if (rapidCountRef.current === 0) return;
    cancelResetTimerRef.current?.();
    cancelResetTimerRef.current = null;
    rapidCountRef.current = 0;
    charsInInputRef.current = 0;
    setVoiceState(prev => {
      if (!prev.voiceWarmingUp) return prev;
      return { ...prev, voiceWarmingUp: false };
    });
  };

  const handleKeyDown = (e: KeyboardEvent): void => {
    if (!voiceEnabled) return;

    // PromptInput is not a valid transcript target — let the hold key
    // flow through instead of swallowing it into stale refs (#33556).
    // Two distinct unmount/unfocus paths (both needed):
    //   - !isActive: local-jsx command hid PromptInput (shouldHidePromptInput)
    //     without registering an overlay — e.g. /install-github-app,
    //     /plugin. Mirrors CommandKeybindingHandlers' isActive gate.
    //   - isModalOverlayActive: overlay (permission dialog, Select with
    //     onCancel) has focus; PromptInput is mounted but focus=false.
    if (!isActive || isModalOverlayActive) return;

    const prevLastTapEnd = lastTapEndRef.current;
    lastTapEndRef.current = -Infinity;
    const hadDeferredTap = cancelDeferredTapTimerRef.current !== null;
    cancelDeferredTapTimerRef.current?.();
    cancelDeferredTapTimerRef.current = null;

    // Official 2.1.334 (`chunk-a0wpwaxa.js` `z3t`): Escape or Ctrl+C cancels
    // active recording (or processing while composer is visible).
    const isCancelKey = e.key === 'escape' || (e.key === 'c' && e.ctrl && !e.shift);
    const currentVoiceState = getVoiceState().voiceState;
    if (isCancelKey && (currentVoiceState === 'recording' || (currentVoiceState === 'processing' && isComposerShown))) {
      e.stopImmediatePropagation();
      voiceCancelRecording?.();
      resetAnchor();
      return;
    }

    if (bareChar !== null && !composerTakesTypedKeys) return;

    // null means the user overrode the default (null-unbind/reassign) —
    // hold-to-talk is disabled via binding. To toggle the feature
    // itself, use /voice.
    if (voiceKeystroke === null) return;

    // Match the configured key. Bare chars match by content (handles
    // batched auto-repeat like "vvv") with a modifier reject so e.g.
    // ctrl+v doesn't trip a "v" binding. Modifier combos go through
    // matchesKeyboardEvent (one event per repeat, no batching).
    let repeatCount: number | null;
    if (bareChar !== null) {
      if (e.ctrl || e.meta || e.shift) {
        repeatCount = null;
      } else {
        // When bound to space, also accept U+3000 (full-width space) —
        // CJK IMEs emit it for the same physical key.
        const normalized = bareChar === ' ' ? normalizeFullWidthSpace(e.key) : e.key;
        repeatCount =
          normalized[0] === bareChar && (normalized.length === 1 || normalized === bareChar.repeat(normalized.length))
            ? normalized.length
            : null;
      }
    } else {
      repeatCount = matchesKeyboardEvent(e, voiceKeystroke) ? 1 : null;
    }

    if (repeatCount === null) {
      resetWarmup();
      // Official 2.1.334 (`chunk-a0wpwaxa.js` `z3t`): in tap mode after kept
      // unsent text (`canResumeTap()`), typing a printable key right after Space
      // cancels the tap recording and inserts `bareChar + key` into the input.
      if (
        voiceMode === 'tap' &&
        bareChar !== null &&
        (currentVoiceState === 'recording' || hadDeferredTap) &&
        e.key.length === 1 &&
        !e.ctrl &&
        !e.meta &&
        canResumeTap?.()
      ) {
        e.stopImmediatePropagation();
        voiceCancelRecording?.();
        const nextVal = (getInputValue?.() ?? '') + bareChar + e.key;
        setInputValueWithCursor?.(nextVal, nextVal.length);
      }
      return;
    }

    // ── Tap-to-toggle mode (Official 2.1.334 `z3t` `me === "tap"`) ──
    if (voiceMode === 'tap') {
      const stateNow = getVoiceState().voiceState;
      const isFirstTap = rapidCountRef.current === 0;
      const canStart = (): boolean => (getInputValue ? getInputValue() === '' : true) || canResumeTap?.() === true;
      if (stateNow === 'idle' && isFirstTap && (!isComposerShown || !canStart())) {
        return;
      }
      if (stateNow === 'processing' && bareChar !== null && isFirstTap) {
        noteStrayKey?.(bareChar);
      } else {
        e.stopImmediatePropagation();
      }
      rapidCountRef.current += repeatCount;
      const startTap = (): void => {
        stripTrailing(0, { anchor: true });
        voiceHandleKeyEvent();
        if (getVoiceState().voiceState === 'idle') {
          resetAnchor();
        }
      };
      cancelResetTimerRef.current?.();
      const tapResetTimer = setTimeout(() => {
        cancelResetTimerRef.current = null;
        resetWarmup();
      }, RAPID_KEY_GAP_MS);
      cancelResetTimerRef.current = () => clearTimeout(tapResetTimer);
      const isStarting = stateNow === 'idle' && isFirstTap;
      lastTapEndRef.current = isStarting ? prevLastTapEnd : Date.now();
      if (stateNow === 'recording') {
        if (bareChar !== null) {
          stripTrailing(repeatCount, { char: bareChar, floor: 0 });
        }
        if (isFirstTap) {
          voiceHandleKeyEvent();
        }
      } else if (isStarting) {
        const gapSinceLastTap = Date.now() - prevLastTapEnd;
        if (gapSinceLastTap >= TAP_COOLDOWN_MS) {
          startTap();
        } else if (repeatCount === 1) {
          const deferredTimer = setTimeout(() => {
            cancelDeferredTapTimerRef.current = null;
            const latestState = appStore?.getState();
            const hasLiveModalOverlay = latestState
              ? Array.from(latestState.activeOverlays).some(id => id !== 'autocomplete')
              : isModalOverlayActiveRef.current;
            const liveVoiceMode = latestState
              ? latestState.settings.voice?.mode === 'tap'
                ? 'tap'
                : 'hold'
              : voiceModeRef.current;
            if (
              gapSinceLastTap >= TAP_SHORT_COOLDOWN_MS &&
              isActiveRef.current &&
              isComposerShownRef.current &&
              !hasLiveModalOverlay &&
              liveVoiceMode === 'tap' &&
              canStart()
            ) {
              startTap();
            }
          }, RAPID_KEY_GAP_MS);
          cancelDeferredTapTimerRef.current = () => clearTimeout(deferredTimer);
        }
      }
      return;
    }

    // Guard: only swallow keypresses when recording was triggered by
    // key-hold. Focus-mode recording also sets voiceState to 'recording',
    // but keypresses should flow through normally (voiceHandleKeyEvent
    // returns early for focus-triggered sessions). We also check voiceState
    // from the store so that if voiceHandleKeyEvent() fails to transition
    // state (module not loaded, stream unavailable) we don't permanently
    // swallow keypresses.
    if (isHoldActiveRef.current && currentVoiceState !== 'idle') {
      // Already recording — swallow continued keypresses and forward
      // to voice for release detection. For bare chars, defensively
      // strip in case the text input handler fired before this one
      // (listener order is not guaranteed). Modifier combos don't
      // insert text, so nothing to strip.
      e.stopImmediatePropagation();
      if (bareChar !== null) {
        stripTrailing(repeatCount, {
          char: bareChar,
          floor: recordingFloorRef.current,
        });
      }
      voiceHandleKeyEvent();
      return;
    }

    // Non-hold recording (focus-mode) or processing ("Transcribing…").
    // Official 2.1.334 #465 + #242: if bare Space is pressed or held again while
    // 'processing', do NOT activate yet (stay in warmup/swallow) and record the
    // stray key so handleVoiceTranscript preserves final words instead of dropping.
    if (currentVoiceState === 'recording') {
      if (bareChar === null) e.stopImmediatePropagation();
      return;
    }
    if (currentVoiceState === 'processing' && bareChar === null) {
      e.stopImmediatePropagation();
      return;
    }

    const countBefore = rapidCountRef.current;
    rapidCountRef.current += repeatCount;

    // ── Activation ────────────────────────────────────────────
    if (bareChar === null || (currentVoiceState === 'idle' && rapidCountRef.current >= HOLD_THRESHOLD)) {
      e.stopImmediatePropagation();
      cancelResetTimerRef.current?.();
      cancelResetTimerRef.current = null;
      rapidCountRef.current = 0;
      isHoldActiveRef.current = true;
      setVoiceState(prev => {
        if (!prev.voiceWarmingUp) return prev;
        return { ...prev, voiceWarmingUp: false };
      });
      if (bareChar !== null) {
        recordingFloorRef.current = stripTrailing(charsInInputRef.current + repeatCount, {
          char: bareChar,
          anchor: true,
        });
        charsInInputRef.current = 0;
        voiceHandleKeyEvent();
      } else {
        stripTrailing(0, { anchor: true });
        voiceHandleKeyEvent(MODIFIER_FIRST_PRESS_FALLBACK_MS);
      }
      if (getVoiceState().voiceState === 'idle') {
        isHoldActiveRef.current = false;
        resetAnchor();
      }
      return;
    }

    // ── Warmup (bare-char only; also runs during 'processing' to swallow held repeats) ──
    if (countBefore >= WARMUP_THRESHOLD) {
      e.stopImmediatePropagation();
      stripTrailing(repeatCount, {
        char: bareChar,
        floor: charsInInputRef.current,
      });
    } else {
      charsInInputRef.current += repeatCount;
      if (currentVoiceState === 'processing') {
        noteStrayKey?.(bareChar);
      }
    }

    // Show warmup feedback once we detect a hold pattern while idle
    if (currentVoiceState === 'idle' && rapidCountRef.current >= WARMUP_THRESHOLD) {
      setVoiceState(prev => {
        if (prev.voiceWarmingUp) return prev;
        return { ...prev, voiceWarmingUp: true };
      });
    }

    cancelResetTimerRef.current?.();
    cancelResetTimerRef.current = scheduleStallResilientResetTimer(() => {
      cancelResetTimerRef.current = null;
      rapidCountRef.current = 0;
      charsInInputRef.current = 0;
      setVoiceState(prev => {
        if (!prev.voiceWarmingUp) return prev;
        return { ...prev, voiceWarmingUp: false };
      });
    });
  };

  // Backward-compat bridge: REPL.tsx doesn't yet wire handleKeyDown to
  // <Box onKeyDown>. Subscribe via useInput and adapt InputEvent →
  // KeyboardEvent until the consumer is migrated (separate PR).
  // TODO(onKeyDown-migration): remove once REPL passes handleKeyDown.
  useInput(
    (_input, _key, event) => {
      const kbEvent = new KeyboardEvent(event.keypress);
      handleKeyDown(kbEvent);
      // handleKeyDown stopped the adapter event, not the InputEvent the
      // emitter actually checks — forward it so the text input's useInput
      // listener is skipped and held spaces don't leak into the prompt.
      if (kbEvent.didStopImmediatePropagation()) {
        event.stopImmediatePropagation();
      }
    },
    { isActive },
  );

  return { handleKeyDown };
}

// TODO(onKeyDown-migration): temporary shim so existing JSX callers
// (<VoiceKeybindingHandler .../>) keep compiling. Remove once REPL.tsx
// wires handleKeyDown directly.
export function VoiceKeybindingHandler(props: VoiceKeybindingHandlerProps): null {
  useVoiceKeybindingHandler(props);
  return null;
}

import { isInputModeCharacter } from 'src/components/PromptInput/inputModes.js'
import { useNotifications } from 'src/context/notifications.js'
import { useEffect, useRef } from 'react'
import stripAnsi from 'strip-ansi'
import { markBackslashReturnUsed } from '../utils/terminalSetupCheck.js'
import { addToHistory } from '../history.js'
import type { InputEvent, Key } from '@anthropic/ink'
import type {
  InlineGhostText,
  PromptInputMode,
  TextInputState,
} from '../types/textInputTypes.js'
import { announceDeletedText, announceForScreenReader } from '@anthropic/ink'
import { isScreenReaderModeEnabled } from '../utils/screenReaderGate.js'
import {
  Cursor,
  getLastKill,
  pushToKillRing,
  recordYank,
  resetKillAccumulation,
  resetYankState,
  updateYankLength,
  yankPop,
} from '@anthropic/ink'
import { env } from '../utils/env.js'
import { isFullscreenEnvEnabled } from '../utils/fullscreen.js'
import type { ImageDimensions } from '../utils/imageResizer.js'
import { getKeybindingFlavor } from '../utils/keybindingFlavor.js'
import { isModifierPressed, prewarmModifiers } from '../utils/modifiers.js'
import { useDoublePress } from './useDoublePress.js'

// biome-ignore lint/suspicious/noConfusingVoidType: void is the correct return type for cursor handlers that return nothing
type MaybeCursor = void | Cursor
type InputHandler = (input: string) => MaybeCursor
type InputMapper = (input: string) => MaybeCursor
const NOOP_HANDLER: InputHandler = () => {}
function mapInput(input_map: Array<[string, InputHandler]>): InputMapper {
  const map = new Map(input_map)
  return function (input: string): MaybeCursor {
    return (map.get(input) ?? NOOP_HANDLER)(input)
  }
}

/** densable cns: double-Esc history only when historyOnClear && mask==="" && trim. */
export function shouldRecordClearedInputInHistory(
  mask: string,
  historyOnClear: boolean,
  value: string,
): boolean {
  return historyOnClear && mask === '' && value.trim() !== ''
}

/** densable Se: masked fields dispatch interrupt, not kill — nothing enters the ring. */
export function shouldPushKilledTextToRing(mask: string): boolean {
  return mask === ''
}

export type LeadingPill = {
  text: string
  onDelete: () => void
}

export type UseTextInputProps = {
  value: string
  onChange: (value: string) => void
  onSubmit?: (value: string) => void
  onExit?: () => void
  onExitMessage?: (show: boolean, key?: string) => void
  onLeftArrowOnEmpty?: () => void
  onLeftArrowOnEmptyMessage?: (show: boolean) => void
  onHistoryUp?: () => void
  onHistoryDown?: () => void
  onHistoryReset?: () => void
  onClearInput?: () => void
  /**
   * densable 2.1.289 holdCleared + 2.1.326 #41 — called immediately before
   * Ctrl+C or Esc Esc clears a non-empty value so the draft (incl. pastes) can
   * be restored on Up.
   */
  onHoldCleared?: () => void
  focus?: boolean
  mask?: string
  /** densable historyOnClear — default true. Masked fields still skip history. */
  historyOnClear?: boolean
  multiline?: boolean
  cursorChar: string
  highlightPastedText?: boolean
  invert: (text: string) => string
  themeText: (text: string) => string
  columns: number
  leadingPill?: LeadingPill
  getInputMode?: () => PromptInputMode
  onImagePaste?: (
    base64Image: string,
    mediaType?: string,
    filename?: string,
    dimensions?: ImageDimensions,
    sourcePath?: string,
  ) => void
  disableCursorMovementForUpDownKeys?: boolean
  disableEscapeDoublePress?: boolean
  maxVisibleLines?: number
  externalOffset: number
  onOffsetChange: (offset: number) => void
  inputFilter?: (input: string, key: Key) => string
  inlineGhostText?: InlineGhostText
  dim?: (text: string) => string
  /**
   * Shared with PromptInput dual-write so paste insertTextAtCursor is visible
   * to the next keystroke before the value prop re-renders.
   */
  liveValueRef?: { current: string }
  liveOffsetRef?: { current: number }
}

export function useTextInput({
  value: originalValue,
  onChange,
  onSubmit,
  onExit,
  onExitMessage,
  onLeftArrowOnEmpty,
  onLeftArrowOnEmptyMessage,
  onHistoryUp,
  onHistoryDown,
  onHistoryReset,
  onClearInput,
  onHoldCleared,
  mask = '',
  historyOnClear = true,
  multiline = false,
  cursorChar,
  invert,
  columns,
  leadingPill,
  getInputMode,
  onImagePaste: _onImagePaste,
  disableCursorMovementForUpDownKeys = false,
  disableEscapeDoublePress = false,
  maxVisibleLines,
  externalOffset,
  onOffsetChange,
  inputFilter,
  inlineGhostText,
  dim,
  liveValueRef: externalLiveValueRef,
  liveOffsetRef: externalLiveOffsetRef,
}: UseTextInputProps): TextInputState & { renderedRowStartOffsets: number[] } {
  // Pre-warm the modifiers module for Apple Terminal (has internal guard, safe to call multiple times)
  if (env.terminal === 'Apple_Terminal') {
    prewarmModifiers()
  }

  const offset = externalOffset
  const setOffset = onOffsetChange
  // App processKeysInBatch can emit several keys in one discreteUpdates pass
  // before React re-renders. Props (value/offset) stay frozen across that
  // batch, so Enter after typed chars would call onSubmit(stale empty/old
  // value) and appear as "swallowed". Track the live text/offset synchronously
  // as we apply each key in the batch.
  //
  // Only sync live refs when *props* change — never overwrite a mid-batch live
  // value with a still-stale prop. Comparing liveValueRef to originalValue is
  // wrong: after onChange('hello') live is ahead of props until the next
  // parent render; a sibling re-render with old originalValue would wipe it
  // and Enter would submit '' (message swallowed).
  //
  // PromptInput may pass shared refs written by insertTextAtCursor on image/
  // large-text paste. Without sharing, paste dual-writes liveInputRef only;
  // the next keystroke rebuilds from this hook's empty liveValueRef and
  // onChange replaces the pill (text+image swallow).
  const ownedLiveValueRef = useRef(originalValue)
  const ownedLiveOffsetRef = useRef(offset)
  const liveValueRef = externalLiveValueRef ?? ownedLiveValueRef
  const liveOffsetRef = externalLiveOffsetRef ?? ownedLiveOffsetRef
  const prevPropValueRef = useRef(originalValue)
  const prevPropOffsetRef = useRef(offset)
  // Official 2.1.327 (#459): preserve preferred visual column across consecutive
  // up/down moves over shorter or blank lines; reset on horizontal moves/edits.
  const preferredColumnRef = useRef<number | undefined>(undefined)
  if (prevPropValueRef.current !== originalValue) {
    prevPropValueRef.current = originalValue
    liveValueRef.current = originalValue
    preferredColumnRef.current = undefined
  }
  if (prevPropOffsetRef.current !== offset) {
    if (offset !== liveOffsetRef.current) {
      preferredColumnRef.current = undefined
    }
    prevPropOffsetRef.current = offset
    liveOffsetRef.current = offset
  }
  // `let` so onInput can rebuild from live refs mid-batch; mapKey handlers
  // read this binding at call time (not capture a frozen Cursor snapshot).
  let pillText = leadingPill?.text ?? ''
  let cursor = Cursor.fromText(
    pillText + liveValueRef.current,
    columns,
    pillText.length + liveOffsetRef.current,
  )
  const { addNotification, removeNotification } = useNotifications()

  const handleCtrlCDoublePress = useDoublePress(
    show => {
      onExitMessage?.(show, 'Ctrl-C')
    },
    () => onExit?.(),
    () => {
      if (originalValue) {
        // densable: holdCleared before clear — Up on empty restores the draft
        onHoldCleared?.()
        liveValueRef.current = ''
        liveOffsetRef.current = 0
        onChange('')
        setOffset(0)
        onHistoryReset?.()
      }
    },
  )

  // Official 2.1.345 (#342): in screen reader mode, Ctrl+C clears the text
  // input field directly without triggering an exit prompt.
  const handleCtrlC = () => {
    if (
      isScreenReaderModeEnabled() &&
      (liveValueRef.current.length > 0 || originalValue.length > 0)
    ) {
      onHoldCleared?.()
      liveValueRef.current = ''
      liveOffsetRef.current = 0
      onChange('')
      setOffset(0)
      onHistoryReset?.()
      announceForScreenReader('Cleared')
      return
    }
    handleCtrlCDoublePress()
  }

  // Official 2.1.326 #169: clear "Esc again to clear" as soon as a second Esc
  // would no longer clear the prompt (input became empty or Esc double-press disabled).
  useEffect(() => {
    if (!originalValue || disableEscapeDoublePress) {
      removeNotification('escape-again-to-clear')
    }
  }, [originalValue, disableEscapeDoublePress, removeNotification])

  // NOTE(keybindings): This escape handler is intentionally NOT migrated to the keybindings system.
  // It's a text-level double-press escape for clearing input, not an action-level keybinding.
  // Double-press Esc clears the input and saves to history - this is text editing behavior,
  // not dialog dismissal, and needs the double-press safety mechanism.
  const handleEscape = useDoublePress(
    (show: boolean) => {
      if (!show) {
        removeNotification('escape-again-to-clear')
        return
      }
      if (!originalValue) {
        return
      }
      addNotification({
        key: 'escape-again-to-clear',
        text: 'Esc again to clear',
        priority: 'immediate',
        timeoutMs: 1000,
      })
    },
    () => {
      // Remove the "Esc again to clear" notification immediately
      removeNotification('escape-again-to-clear')
      onClearInput?.()
      if (originalValue) {
        // Official 2.1.326 #41: hold draft (including pastedContents) before clearing
        // so ↑ restores pasted text and images.
        onHoldCleared?.()
        // densable cns + ELe: s && p==="" && trim — skip history for masked
        // fields, and prepend `!` when clearing a bash-mode draft.
        if (
          shouldRecordClearedInputInHistory(mask, historyOnClear, originalValue)
        ) {
          const inputMode = getInputMode?.()
          addToHistory(
            inputMode === 'bash' ? `!${originalValue}` : originalValue,
          )
        }
        onChange('')
        setOffset(0)
        onHistoryReset?.()
      }
    },
  )

  const handleEmptyCtrlD = useDoublePress(
    show => {
      if (originalValue !== '') {
        return
      }
      onExitMessage?.(show, 'Ctrl-D')
    },
    () => {
      if (originalValue !== '') {
        return
      }
      onExit?.()
    },
  )

  function handleCtrlD(): MaybeCursor {
    if (cursor.text === pillText && liveValueRef.current === '') {
      // When input is empty, handle double-press
      handleEmptyCtrlD()
      return cursor
    }
    // When input is not empty, delete forward like iPython
    return cursor.del()
  }

  function backspaceOrDeletePill(target: Cursor = cursor): Cursor {
    if (pillText !== '' && target.offset === pillText.length) {
      return Cursor.fromText(target.text.slice(pillText.length), columns, 0)
    }
    return target.deleteTokenBefore() ?? target.backspaceH()
  }

  function recordKill(killed: string, direction: 'append' | 'prepend'): string {
    const cleanKilled =
      pillText !== '' && killed.startsWith(pillText)
        ? killed.slice(pillText.length)
        : killed
    if (shouldPushKilledTextToRing(mask)) {
      pushToKillRing(cleanKilled, direction)
    }
    announceDeletedText(cleanKilled, mask)
    return cleanKilled
  }

  function killToLineEnd(): Cursor {
    const { cursor: newCursor, killed } = cursor.deleteToLineEnd()
    recordKill(killed, 'append')
    return newCursor
  }

  function killToLineStart(): Cursor {
    const { cursor: newCursor, killed } = cursor.deleteToLineStart()
    const cleanKilled = recordKill(killed, 'prepend')
    // densable BTt ft(): Ctrl+U yank hint when unmasked kill is ≥3 chars.
    if (mask === '' && cleanKilled.length >= 3) {
      addNotification({
        key: 'kill-paste-hint',
        kind: 'hint',
        text: 'Ctrl+Y to paste deleted text',
        priority: 'immediate',
        timeoutMs: 5000,
      })
    }
    return newCursor
  }

  /**
   * densable BTt Jt: write live refs only after onChange. PromptInput rejects
   * empty-box `?` / `!` (help / bash mode) without committing; sharing liveInputRef
   * then still writing nextCursor.text left the rejected char in the next keystroke.
   * Owned (non-shared) refs still dual-write — there is no parent to reject.
   */
  function commitLiveCursor(rawNext: Cursor): void {
    const pillStillPresent =
      pillText !== '' && rawNext.text.startsWith(pillText)
    const next =
      pillStillPresent && rawNext.offset < pillText.length
        ? new Cursor(rawNext.measuredText, pillText.length)
        : rawNext
    const previous = cursor.text.slice(pillText.length)
    const nextText = pillStillPresent
      ? next.text.slice(pillText.length)
      : next.text
    const nextOffset = next.offset - (pillStillPresent ? pillText.length : 0)
    if (previous !== nextText) {
      onChange(nextText)
    }
    // Shared liveInputRef: PromptInput onChange may refuse `?` / `!`. If the
    // parent never dual-wrote, keep the old buffer. Tab→spaces rewrite still
    // updates live (liveValueRef !== previous) so we must not treat that as reject.
    if (
      externalLiveValueRef &&
      previous !== nextText &&
      liveValueRef.current === previous
    ) {
      return
    }
    setOffset(nextOffset)
    liveValueRef.current = nextText
    liveOffsetRef.current = nextOffset
    if (pillText !== '' && !pillStillPresent) {
      pillText = ''
      leadingPill?.onDelete()
    }
  }

  const readline = getKeybindingFlavor() === 'readline'

  function moveForwardWord(): Cursor {
    return readline ? cursor.forwardWord() : cursor.nextWord()
  }

  function moveBackwardWord(): Cursor {
    return readline ? cursor.backwardWord() : cursor.prevWord()
  }

  // densable 2.1.239 Re() — readline backwardKillWord, classic deleteWordBefore.
  function killWordBefore(): Cursor {
    const { cursor: newCursor, killed } = readline
      ? cursor.backwardKillWord()
      : cursor.deleteWordBefore()
    recordKill(killed, 'prepend')
    return newCursor
  }

  // densable 2.1.239 Ie() — readline Meta+d killWord; classic deleteWordAfter.
  function killWordAfter(): Cursor {
    if (readline) {
      const { cursor: newCursor, killed } = cursor.killWord()
      recordKill(killed, 'append')
      return newCursor
    }
    return cursor.deleteWordAfter()
  }

  // densable 2.1.238 SEA Ctrl+W: readline → WORD (whitespace), classic → word.
  function killCtrlW(): Cursor {
    const { cursor: newCursor, killed } =
      getKeybindingFlavor() === 'readline'
        ? cursor.deleteWORDBefore()
        : cursor.deleteWordBefore()
    recordKill(killed, 'prepend')
    return newCursor
  }

  function yank(): Cursor {
    const text = getLastKill()
    if (text.length > 0) {
      const startOffset = Math.max(0, cursor.offset - pillText.length)
      const newCursor = cursor.insert(text)
      recordYank(startOffset, text.length)
      return newCursor
    }
    return cursor
  }

  function handleYankPop(): Cursor {
    const popResult = yankPop()
    if (!popResult) {
      return cursor
    }
    const { text, start, length } = popResult
    const pillStart = pillText.length + start
    // Replace the previously yanked text with the new one
    const before = cursor.text.slice(0, pillStart)
    const after = cursor.text.slice(pillStart + length)
    const newText = before + text + after
    const newOffset = pillStart + text.length
    updateYankLength(text.length)
    return Cursor.fromText(newText, columns, newOffset)
  }

  const handleCtrl = mapInput([
    ['a', () => cursor.startOfLogicalLine()],
    ['b', () => cursor.left()],
    ['c', handleCtrlC],
    ['d', handleCtrlD],
    ['e', () => cursor.endOfLogicalLine()],
    ['f', () => cursor.right()],
    ['h', () => backspaceOrDeletePill()],
    ['k', killToLineEnd],
    ['n', () => downOrHistoryDown()],
    ['p', () => upOrHistoryUp()],
    ['u', killToLineStart],
    ['w', killCtrlW],
    ['y', yank],
  ])

  const handleMeta = mapInput([
    ['b', moveBackwardWord],
    ['f', moveForwardWord],
    ['d', killWordAfter],
    ['y', handleYankPop],
  ])

  function handleEnter(key: Key) {
    if (
      multiline &&
      cursor.offset > pillText.length &&
      cursor.text[cursor.offset - 1] === '\\'
    ) {
      // Track that the user has used backslash+return
      markBackslashReturnUsed()
      return cursor.backspaceH().insert('\n')
    }
    // Meta+Enter or Shift+Enter inserts a newline
    if (key.meta || key.shift) {
      return cursor.insert('\n')
    }
    // Apple Terminal doesn't support custom Shift+Enter keybindings,
    // so we use native macOS modifier detection to check if Shift is held
    if (env.terminal === 'Apple_Terminal' && isModifierPressed('shift')) {
      return cursor.insert('\n')
    }
    // Prefer liveValueRef: same-batch typed chars may not have re-rendered yet.
    onSubmit?.(liveValueRef.current)
  }

  function upOrHistoryUp() {
    if (disableCursorMovementForUpDownKeys) {
      preferredColumnRef.current = undefined
      onHistoryUp?.()
      return cursor
    }
    if (
      pillText !== '' &&
      onHistoryUp &&
      cursor.getPosition().line <=
        cursor.measuredText.getPositionFromOffset(pillText.length).line
    ) {
      preferredColumnRef.current = undefined
      onHistoryUp()
      return cursor
    }
    const targetColumn =
      preferredColumnRef.current ?? cursor.getPosition().column
    // Try to move by wrapped lines first
    const cursorUp = cursor.up(targetColumn)
    if (!cursorUp.equals(cursor)) {
      preferredColumnRef.current = cursorUp.stickyColumn ?? targetColumn
      return cursorUp
    }

    // If we can't move by wrapped lines and this is multiline input,
    // try to move by logical lines (to handle paragraph boundaries)
    if (multiline) {
      const cursorUpLogical = cursor.upLogicalLine()
      if (!cursorUpLogical.equals(cursor)) {
        preferredColumnRef.current = targetColumn
        return cursorUpLogical
      }
    }

    // Can't move up at all - trigger history navigation
    preferredColumnRef.current = undefined
    onHistoryUp?.()
    return cursor
  }
  function downOrHistoryDown() {
    if (disableCursorMovementForUpDownKeys) {
      preferredColumnRef.current = undefined
      onHistoryDown?.()
      return cursor
    }
    const targetColumn =
      preferredColumnRef.current ?? cursor.getPosition().column
    // Try to move by wrapped lines first
    const cursorDown = cursor.down(targetColumn)
    if (!cursorDown.equals(cursor)) {
      preferredColumnRef.current = cursorDown.stickyColumn ?? targetColumn
      return cursorDown
    }

    // If we can't move by wrapped lines and this is multiline input,
    // try to move by logical lines (to handle paragraph boundaries)
    if (multiline) {
      const cursorDownLogical = cursor.downLogicalLine()
      if (!cursorDownLogical.equals(cursor)) {
        preferredColumnRef.current = targetColumn
        return cursorDownLogical
      }
    }

    // Can't move down at all - trigger history navigation
    preferredColumnRef.current = undefined
    onHistoryDown?.()
    return cursor
  }

  function mapKey(key: Key): InputMapper {
    switch (true) {
      case key.escape:
        return () => {
          // Skip when a keybinding context (e.g. Autocomplete) owns escape.
          // useKeybindings can't shield us via stopImmediatePropagation —
          // BaseTextInput's useInput registers first (child effects fire
          // before parent effects), so this handler has already run by the
          // time the keybinding's handler stops propagation.
          if (disableEscapeDoublePress) return cursor
          handleEscape()
          // Return the current cursor unchanged - handleEscape manages state internally
          return cursor
        }
      case key.leftArrow && key.super:
        return () => cursor.startOfLine()
      case key.rightArrow && key.super:
        return () => cursor.endOfLine()
      case key.leftArrow && (key.ctrl || key.meta || key.fn):
        return moveBackwardWord
      case key.rightArrow && (key.ctrl || key.meta || key.fn):
        return moveForwardWord
      case key.backspace:
        return key.super
          ? killToLineStart
          : key.meta || key.ctrl
            ? killWordBefore
            : () => backspaceOrDeletePill()
      case key.delete:
        return key.super || key.meta ? killToLineEnd : () => cursor.del()
      case key.ctrl:
        return handleCtrl
      case key.super:
        return NOOP_HANDLER
      case key.home:
        return () => cursor.startOfLine()
      case key.end:
        return () => cursor.endOfLine()
      case key.pageDown:
        // In fullscreen mode, PgUp/PgDn scroll the message viewport instead
        // of moving the cursor — no-op here, ScrollKeybindingHandler handles it.
        if (isFullscreenEnvEnabled()) {
          return NOOP_HANDLER
        }
        return () => cursor.endOfLine()
      case key.pageUp:
        if (isFullscreenEnvEnabled()) {
          return NOOP_HANDLER
        }
        return () => cursor.startOfLine()
      case key.wheelUp:
      case key.wheelDown:
        // Mouse wheel events only exist when fullscreen mouse tracking is on.
        // ScrollKeybindingHandler handles them; no-op here to avoid inserting
        // the raw SGR sequence as text.
        return NOOP_HANDLER
      case key.return:
        // Must come before key.meta so Option+Return inserts newline
        return () => handleEnter(key)
      case key.meta:
        return handleMeta
      case key.tab:
        return () => cursor
      case key.upArrow && !key.shift:
        return upOrHistoryUp
      case key.downArrow && !key.shift:
        return downOrHistoryDown
      case key.leftArrow:
        return () => {
          if (
            onLeftArrowOnEmpty &&
            (cursor.offset === 0 || cursor.offset === pillText.length) &&
            originalValue === ''
          ) {
            if (onLeftArrowOnEmptyMessage) {
              onLeftArrowOnEmptyMessage(true)
            } else {
              onLeftArrowOnEmpty()
            }
            return cursor
          }
          return cursor.left()
        }
      case key.rightArrow:
        return () => cursor.right()
      default: {
        return function (input: string) {
          switch (true) {
            // Home key
            case input === '\x1b[H' || input === '\x1b[1~':
              return cursor.startOfLine()
            // End key
            case input === '\x1b[F' || input === '\x1b[4~':
              return cursor.endOfLine()
            // Official densable: bare \n is name "enter". Multiline inserts
            // newline; single-line does not submit (only name "return" does).
            case input === '\n':
              return multiline ? cursor.insert('\n') : cursor
            default: {
              // Trailing \r after text is SSH-coalesced Enter ("o\r") —
              // strip it so the Enter isn't inserted as content. Lone \r
              // here is Alt+Enter leaking through (META_KEY_CODE_RE doesn't
              // match \x1b\r) — leave it for the \r→\n below. Embedded \r
              // is multi-line paste from a terminal without bracketed
              // paste — convert to \n. Backslash+\r is a stale VS Code
              // Shift+Enter binding (pre-#8991 /terminal-setup wrote
              // args.text "\\\r\n" to keybindings.json); keep the \r so
              // it becomes \n below (anthropics/claude-code#31316).
              const text = stripAnsi(input)
                // eslint-disable-next-line custom-rules/no-lookbehind-regex -- .replace(re, str) on 1-2 char keystrokes: no-match returns same string (Object.is), regex never runs
                .replace(/(?<=[^\\\r\n])\r$/, '')
                .replace(/\r/g, '\n')
              if (
                cursor.offset === pillText.length &&
                isInputModeCharacter(input)
              ) {
                return cursor.insert(text).left()
              }
              return cursor.insert(text)
            }
          }
        }
      }
    }
  }

  // Check if this is a kill command (Ctrl+K, Ctrl+U, Ctrl+W, or Meta+Backspace/Delete)
  function isKillKey(key: Key, input: string): boolean {
    if (key.ctrl && (input === 'k' || input === 'u' || input === 'w')) {
      return true
    }
    // densable 2.1.239 ot() — readline Meta+d is a kill; Ctrl/Meta+Backspace too.
    if (readline && key.meta && !key.ctrl && input === 'd') {
      return true
    }
    if (key.backspace && (key.meta || key.super || key.ctrl)) {
      return true
    }
    if (key.delete && (key.meta || key.super)) {
      return true
    }
    return false
  }

  // Check if this is a yank command (Ctrl+Y or Alt+Y)
  function isYankKey(key: Key, input: string): boolean {
    return (key.ctrl || key.meta) && input === 'y'
  }

  // Official 2.1.327 (#459): vertical movement keys preserve preferredColumnRef;
  // all horizontal movements and edits reset it.
  function isVerticalMoveKey(key: Key, input: string): boolean {
    if (
      (key.upArrow || key.downArrow) &&
      !key.shift &&
      !key.ctrl &&
      !key.meta &&
      !key.super
    ) {
      return true
    }
    return (
      key.ctrl && !key.meta && !key.super && (input === 'p' || input === 'n')
    )
  }

  function onInput(input: string, key: Key, _event?: InputEvent): void {
    // Note: Image paste shortcut (chat:imagePaste) is handled via useKeybindings in PromptInput

    // Official densable 2.1.210 main prompt: insert comes from KeyboardEvent
    // `q.key` + tS_ blacklist (BaseTextInput onKeyDown), not InputEvent sji +
    // sequence recovery. Wheel/mouse names never insert text.
    if (key.wheelUp || key.wheelDown) {
      return
    }

    // #169 (2.1.326): any non-Esc key cancels the "Esc again to clear" window,
    // so dismiss the stale notice immediately.
    if (!key.escape) {
      removeNotification('escape-again-to-clear')
    }

    // Rebuild from live refs so a multi-key stdin batch (typed chars + Enter)
    // does not keep inserting into the props snapshot from this render.
    cursor = Cursor.fromText(
      pillText + liveValueRef.current,
      columns,
      pillText.length + liveOffsetRef.current,
    )

    // Payload is already official KeyboardEvent insert text (or paste
    // InputEvent.input). No sequence-recovery bridge — that re-typed
    // multi-char SGR residue (MMM8MMMM) after sji emptied it.
    const recovered = input

    // Apply filter if provided
    const filteredInput = inputFilter ? inputFilter(recovered, key) : recovered

    // If the input was filtered out, do nothing
    if (filteredInput === '' && recovered !== '') {
      return
    }

    // Fix Issue #1853: Filter DEL characters that interfere with backspace in SSH/tmux
    // In SSH/tmux environments, backspace generates both key events and raw DEL chars
    if (!key.backspace && !key.delete && input.includes('\x7f')) {
      const delCount = (input.match(/\x7f/g) || []).length

      // Apply all DEL characters as backspace operations synchronously
      // Try to delete tokens first, fall back to character backspace
      let currentCursor = cursor
      for (let i = 0; i < delCount; i++) {
        currentCursor = backspaceOrDeletePill(currentCursor)
      }

      // Update state once with the final result
      if (!cursor.equals(currentCursor)) {
        commitLiveCursor(currentCursor)
      }
      preferredColumnRef.current = undefined
      resetKillAccumulation()
      resetYankState()
      return
    }

    // Reset kill accumulation for non-kill keys
    if (!isKillKey(key, filteredInput)) {
      resetKillAccumulation()
    }

    // Reset yank state for non-yank keys (breaks yank-pop chain)
    if (!isYankKey(key, filteredInput)) {
      resetYankState()
    }

    // Reset preferred column on any horizontal movement or edit
    if (!isVerticalMoveKey(key, filteredInput)) {
      preferredColumnRef.current = undefined
    }

    const nextCursor = mapKey(key)(filteredInput)
    if (nextCursor) {
      if (!cursor.equals(nextCursor)) {
        commitLiveCursor(nextCursor)
      }
      // SSH-coalesced Enter: on slow links, "o" + Enter can arrive as one
      // chunk "o\r". parseKeypress only matches s === '\r', so it hit the
      // default handler above (which stripped the trailing \r). Text with
      // exactly one trailing \r is coalesced Enter; lone \r is Alt+Enter
      // (newline); embedded \r is multi-line paste.
      // Prefer path: parse-keypress now splits "o\r" into separate keys so
      // handleEnter runs on \r with liveValueRef already updated.
      if (
        filteredInput.length > 1 &&
        filteredInput.endsWith('\r') &&
        !filteredInput.slice(0, -1).includes('\r') &&
        // Backslash+CR is a stale VS Code Shift+Enter binding, not
        // coalesced Enter. See default handler above.
        filteredInput[filteredInput.length - 2] !== '\\'
      ) {
        onSubmit?.(liveValueRef.current)
      }
    }
  }

  // Prepare ghost text for rendering - validate insertPosition matches current
  // cursor offset to prevent stale ghost text from a previous keystroke causing
  // a one-frame jitter (ghost text state is updated via useEffect after render)
  const ghostTextForRender =
    inlineGhostText && dim && inlineGhostText.insertPosition === offset
      ? { text: inlineGhostText.text, dim }
      : undefined

  const cursorPos = cursor.getPosition()

  return {
    onInput,
    renderedValue: cursor.render(
      cursorChar,
      mask,
      invert,
      ghostTextForRender,
      maxVisibleLines,
    ),
    offset,
    setOffset,
    cursorLine: cursorPos.line - cursor.getViewportStartLine(maxVisibleLines),
    cursorColumn: cursorPos.column,
    viewportCharOffset: cursor.getViewportCharOffset(maxVisibleLines),
    viewportCharEnd: cursor.getViewportCharEnd(maxVisibleLines),
    renderedRowStartOffsets: cursor.getRenderedRowStartOffsets(maxVisibleLines),
  }
}

/**
 * Official 2.1.293 (#314) `hb = 150`, `vp = new WeakMap`, `bb`, `wb` —
 * track same-microtask / 150ms same-chunk input window so pasted text
 * (e.g. with repeated start/end words) is not re-processed as typed.
 */
export const SAME_CHUNK_WINDOW_MS = 150
const sameChunkTimestamps = new WeakMap<
  object,
  { sameChunk: boolean; at: number }
>()

export function markSameChunkInput(key: object): void {
  const entry = { sameChunk: true, at: performance.now() }
  sameChunkTimestamps.set(key, entry)
  queueMicrotask(() => {
    entry.sameChunk = false
  })
}

export function isWithinSameChunk(key: object): boolean {
  const entry = sameChunkTimestamps.get(key)
  return (
    entry !== undefined &&
    (entry.sameChunk || performance.now() - entry.at < SAME_CHUNK_WINDOW_MS)
  )
}

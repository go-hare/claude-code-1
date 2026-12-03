import React, { useCallback, useState } from 'react'
import type { Key } from '@anthropic/ink'
import type { VimInputState, VimMode } from '../types/textInputTypes.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { Cursor } from '@anthropic/ink'
import { firstGrapheme, lastGrapheme } from '../utils/intl.js'
import {
  clampVimNormalOffset,
  executeIndent,
  executeJoin,
  executeLineOp,
  executeOpenLine,
  executeOperatorFind,
  executeOperatorMotion,
  executeOperatorTextObj,
  executePaste,
  executeReplace,
  executeSubstitute,
  executeToggleCase,
  executeX,
  repeatVisualCase,
  repeatVisualOp,
  repeatVisualReplace,
  type OperatorContext,
} from '../vim/operators.js'
import {
  type TransitionContext,
  transition,
  visualTransition,
} from '../vim/transitions.js'
import {
  createInitialPersistentState,
  createInitialVimState,
  isChangeOperatorRecord,
  type PersistentState,
  type RecordedChange,
  type VimState,
  type WantedColumn,
} from '../vim/types.js'
import {
  getVimInsertModeRemaps,
  isVimInsertRemapPrefix,
  matchPendingVimInsertRemap,
  type PendingVimInsertRemap,
} from '../vim/vimInsertModeRemaps.js'
import { type UseTextInputProps, useTextInput } from './useTextInput.js'

type UseVimInputProps = Omit<UseTextInputProps, 'inputFilter'> & {
  onModeChange?: (mode: VimMode) => void
  onUndo?: () => void
  onHistorySearch?: () => void
  inputFilter?: UseTextInputProps['inputFilter']
}

/**
 * densable 2.1.219 #14 pure gate (before mapping arrows → h/j/k/l):
 *   idle && !shift && (up || down || (left && text === ""))
 * When true → delegate to textInput.handleKeyDown (history / agent view).
 *
 * densable `z.text` is the single input buffer. Local Prompt/Vim path is
 * always React-controlled (`UseTextInputProps.value: string` required) —
 * there is no separate uncontrolled live buffer; `props.value` IS densable
 * z.text at the key handler (same as Cursor.fromText(props.value, ...)).
 */
export function shouldDelegateVimIdleArrowToTextInput(input: {
  commandType: string
  shift: boolean
  upArrow: boolean
  downArrow: boolean
  leftArrow: boolean
  /** densable z.text — controlled input value */
  text: string
}): boolean {
  return (
    input.commandType === 'idle' &&
    !input.shift &&
    (input.upArrow || input.downArrow || (input.leftArrow && input.text === ''))
  )
}

export function useVimInput(props: UseVimInputProps): VimInputState {
  const vimStateRef = React.useRef<VimState>(createInitialVimState())
  const [mode, setMode] = useState<VimMode>('INSERT')

  const persistentRef = React.useRef<PersistentState>(
    createInitialPersistentState(),
  )
  // densable S.current — lastChange ref when a change-op enters INSERT (Poa).
  // Esc merges insertedText only if lastChange is still that same object.
  const changeOpEnteredInsertRef = React.useRef<RecordedChange | null>(null)
  // Official _.current — first key of a two-key INSERT remap sequence.
  const pendingRemapRef = React.useRef<PendingVimInsertRemap | null>(null)

  // inputFilter is applied once at the top of handleVimInput (not here) so
  // vim-handled paths that return without calling textInput.onInput still
  // run the filter — otherwise a stateful filter (e.g. lazy-space-after-
  // pill) stays armed across an Escape → NORMAL → INSERT round-trip.
  const textInput = useTextInput({ ...props, inputFilter: undefined })
  const { onModeChange, inputFilter } = props

  const switchToInsertMode = useCallback(
    (offset?: number): void => {
      if (offset !== undefined) {
        textInput.setOffset(offset)
      }
      pendingRemapRef.current = null
      vimStateRef.current = { mode: 'INSERT', insertedText: '' }
      setMode('INSERT')
      onModeChange?.('INSERT')
    },
    [textInput, onModeChange],
  )

  const switchToNormalMode = useCallback(
    (opts?: {
      claimEmptyInsert?: boolean
      buffer?: { text: string; offset: number }
    }): void => {
      const current = vimStateRef.current
      // densable exit-INSERT lastChange merge (S.current + Poa):
      //   c-motion + typed text → lastChange keeps operator + insertedText
      //   claimEmptyInsert (jj remap) without Poa → still records empty insert
      //   plain insert → type:"insert"
      if (current.mode === 'INSERT') {
        const last = persistentRef.current.lastChange
        const isTrackedChangeOp = last === changeOpEnteredInsertRef.current
        if (
          last &&
          isTrackedChangeOp &&
          current.insertedText &&
          (last.type === 'operator' ||
            last.type === 'operatorFind' ||
            last.type === 'operatorTextObj') &&
          last.op === 'change'
        ) {
          persistentRef.current.lastChange = {
            ...last,
            insertedText: current.insertedText,
          }
        } else if (
          current.insertedText ||
          (opts?.claimEmptyInsert && !isChangeOperatorRecord(last))
        ) {
          // densable: claimEmptyInsert || insertedText → type insert
          // (claimEmptyInsert true with empty text still stamps insert "")
          if (current.insertedText || opts?.claimEmptyInsert) {
            persistentRef.current.lastChange = {
              type: 'insert',
              text: current.insertedText,
            }
          }
        }
        changeOpEnteredInsertRef.current = null
      }

      pendingRemapRef.current = null

      // Vim behavior: move cursor left by 1 when exiting insert mode
      // densable: prefer opts.buffer when remap rewrote the buffer.
      const bufText = opts?.buffer?.text ?? props.value
      const offset = opts?.buffer?.offset ?? textInput.offset
      if (offset > 0 && bufText[offset - 1] !== '\n') {
        textInput.setOffset(offset - 1)
      } else if (opts?.buffer) {
        textInput.setOffset(offset)
      }

      vimStateRef.current = { mode: 'NORMAL', command: { type: 'idle' } }
      setMode('NORMAL')
      onModeChange?.('NORMAL')
    },
    [onModeChange, textInput, props.value],
  )

  function createOperatorContext(
    cursor: Cursor,
    isReplay: boolean = false,
  ): OperatorContext {
    return {
      cursor,
      text: props.value,
      setText: (newText: string) => props.onChange(newText),
      setOffset: (offset: number) => textInput.setOffset(offset),
      enterInsert: (offset: number) => switchToInsertMode(offset),
      getRegister: () => persistentRef.current.register,
      getRegisterIsLinewise: () => persistentRef.current.registerIsLinewise,
      setRegister: (content: string, linewise: boolean) => {
        // densable 2.1.221 #20: writes go to vimSharedState via accessors
        persistentRef.current.register = content
        persistentRef.current.registerIsLinewise = linewise
      },
      getLastFind: () => persistentRef.current.lastFind,
      setLastFind: (type, char) => {
        persistentRef.current.lastFind = { type, char }
      },
      recordChange: isReplay
        ? () => {}
        : (change: RecordedChange) => {
            persistentRef.current.lastChange = change
            // densable: when change-op enters INSERT, track for Esc merge
            if (
              isChangeOperatorRecord(change) &&
              vimStateRef.current.mode === 'INSERT'
            ) {
              changeOpEnteredInsertRef.current = change
            }
          },
    }
  }

  /**
   * densable F/L — when replaying a change that carried insertedText,
   * wrap setText/enterInsert so the typed text is re-applied after the op.
   */
  function withInsertedText(
    ctx: OperatorContext,
    insertedText: string | undefined,
  ): OperatorContext {
    if (!insertedText) return ctx
    let text = ctx.text
    return {
      ...ctx,
      setText: (newText: string) => {
        text = newText
        ctx.setText(newText)
      },
      enterInsert: (offset: number) => {
        const next = text.slice(0, offset) + insertedText + text.slice(offset)
        ctx.setText(next)
        ctx.setOffset(
          offset +
            insertedText.length -
            (lastGrapheme(insertedText).length || 1),
        )
      },
    }
  }

  function replayLastChange(): void {
    const change = persistentRef.current.lastChange
    if (!change) return

    const cursor = Cursor.fromText(props.value, props.columns, textInput.offset)
    let ctx = createOperatorContext(cursor, true)
    if ('insertedText' in change && change.insertedText !== undefined) {
      ctx = withInsertedText(ctx, change.insertedText)
    }

    switch (change.type) {
      case 'insert':
        if (change.text) {
          const newCursor = cursor.insert(change.text)
          props.onChange(newCursor.text)
          textInput.setOffset(newCursor.offset)
        }
        break

      case 'x':
        executeX(change.count, ctx)
        break

      case 'substitute':
        executeSubstitute(change.count, ctx)
        break

      case 'visualReplace':
        repeatVisualReplace(change.char, change.span, change.linewise, ctx)
        break

      case 'visualCase':
        repeatVisualCase(change.caseOp, change.span, change.linewise, ctx)
        break

      case 'replace':
        executeReplace(change.char, change.count, ctx)
        break

      case 'toggleCase':
        executeToggleCase(change.count, ctx)
        break

      case 'indent':
        executeIndent(change.dir, change.count, ctx)
        break

      case 'join':
        executeJoin(change.count, ctx)
        break

      case 'openLine':
        executeOpenLine(change.direction, ctx)
        break

      case 'operator':
        if (change.motion === change.op[0]) {
          // line op (cc/dd/yy)
          executeLineOp(change.op, change.count, ctx)
        } else {
          executeOperatorMotion(change.op, change.motion, change.count, ctx)
        }
        break

      case 'operatorFind':
        executeOperatorFind(
          change.op,
          change.find,
          change.char,
          change.count,
          ctx,
        )
        break

      case 'operatorTextObj':
        executeOperatorTextObj(
          change.op,
          change.scope,
          change.objType,
          change.count,
          ctx,
        )
        break

      case 'paste':
        executePaste(change.after, change.count, ctx)
        break

      case 'visualOp':
        repeatVisualOp(change.op, change.span, change.linewise, ctx)
        break

      case 'visualChange': {
        // densable vPp simplified: replace [from,to) with text
        const { from, to, text: ins } = change
        const next = props.value.slice(0, from) + ins + props.value.slice(to)
        props.onChange(next)
        const lastGr = lastGrapheme(ins)
        textInput.setOffset(
          Math.max(from, from + ins.length - (lastGr.length || 1)),
        )
        break
      }
    }
  }

  function withWantedTracking(
    ctx: TransitionContext,
    onMutate: () => void,
  ): TransitionContext {
    return {
      ...ctx,
      setText: (newText: string) => {
        onMutate()
        ctx.setText(newText)
      },
      setOffset: (offset: number) => {
        onMutate()
        ctx.setOffset(offset)
      },
      enterInsert: (offset: number) => {
        onMutate()
        ctx.enterInsert(offset)
      },
      setRegister: (content: string, linewise: boolean) => {
        onMutate()
        ctx.setRegister(content, linewise)
      },
    }
  }

  function resolveWantedColumn(
    nextWanted: WantedColumn | null | undefined,
    mutated: boolean,
    prevWanted: WantedColumn | null | undefined,
  ): WantedColumn | undefined {
    if (nextWanted !== undefined) {
      return nextWanted ?? undefined
    }
    return mutated ? undefined : (prevWanted ?? undefined)
  }

  function handleVimInput(rawInput: string, key: Key): void {
    const state = vimStateRef.current
    // Run inputFilter in all modes so stateful filters disarm on any key,
    // but only apply the transformed input in INSERT — NORMAL-mode command
    // lookups expect single chars and a prepended space would break them.
    const filtered = inputFilter ? inputFilter(rawInput, key) : rawInput
    const input = state.mode === 'INSERT' ? filtered : rawInput
    const cursor = Cursor.fromText(props.value, props.columns, textInput.offset)

    if (key.ctrl) {
      if (state.mode === 'VISUAL') {
        switchToNormalMode()
        return
      }
      textInput.onInput(input, key)
      return
    }

    // NOTE(keybindings): This escape handler is intentionally NOT migrated to the keybindings system.
    // It's vim's standard INSERT->NORMAL mode switch - a vim-specific behavior that should not be
    // configurable via keybindings. Vim users expect Esc to always exit INSERT mode.
    if (key.escape && state.mode === 'INSERT') {
      switchToNormalMode()
      return
    }

    // Escape in NORMAL mode cancels any pending command (replace, operator, etc.)
    if (key.escape && state.mode === 'NORMAL') {
      vimStateRef.current = {
        mode: 'NORMAL',
        command: { type: 'idle' },
        wanted: state.wanted,
      }
      return
    }

    // Escape in VISUAL mode cancels pending visual command or exits VISUAL to NORMAL
    if (key.escape && state.mode === 'VISUAL') {
      if (state.command.type !== 'idle') {
        vimStateRef.current = { ...state, command: { type: 'idle' } }
      } else {
        const clamped = clampVimNormalOffset(cursor, cursor.offset)
        if (clamped !== cursor.offset) {
          textInput.setOffset(clamped)
        }
        switchToNormalMode()
      }
      return
    }

    // Pass Enter to base handler regardless of mode (allows submission from NORMAL)
    if (key.return && state.mode !== 'VISUAL') {
      textInput.onInput(input, key)
      return
    }

    if (state.mode === 'INSERT') {
      // Official SFs/GGy: two-key INSERT remaps (e.g. jj → Esc).
      if (!(key.backspace || key.delete || key.return || key.escape)) {
        const remaps = getVimInsertModeRemaps()
        if (remaps.size > 0 && input) {
          const nfcInput = input.normalize('NFC')
          // Whole input is already a remap key (paste / multi-char burst).
          if (remaps.has(nfcInput)) {
            pendingRemapRef.current = null
            logEvent('vim_insert_remap', {
              sequence:
                nfcInput as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            })
            switchToNormalMode({ claimEmptyInsert: true })
            return
          }
          // Complete a pending first-key within timeout at same offset.
          const pendingMatch = matchPendingVimInsertRemap(
            remaps,
            pendingRemapRef.current,
            nfcInput,
            textInput.offset,
            props.value,
          )
          if (pendingMatch) {
            const pending = pendingRemapRef.current!
            pendingRemapRef.current = null
            // Undo the first key from buffer if it was recorded into text.
            if (pending.recorded && state.insertedText.endsWith(pending.char)) {
              vimStateRef.current = {
                mode: 'INSERT',
                insertedText: state.insertedText.slice(0, -pending.char.length),
              }
            }
            const removeStart = textInput.offset - pendingMatch.removeLen
            if (removeStart >= 0) {
              const nextText =
                props.value.slice(0, removeStart) +
                props.value.slice(textInput.offset)
              props.onChange(nextText)
              textInput.setOffset(removeStart)
            }
            logEvent('vim_insert_remap', {
              sequence:
                pendingMatch.matchedKey as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            })
            switchToNormalMode({ claimEmptyInsert: true })
            return
          }
          // Arm pending if this grapheme is a remap prefix.
          const first = firstGrapheme(nfcInput)
          if (first && isVimInsertRemapPrefix(remaps, first)) {
            pendingRemapRef.current = {
              char: first,
              at: Date.now(),
              offsetAfter: textInput.offset + nfcInput.length,
              recorded: [...nfcInput].length === 1,
            }
          } else {
            pendingRemapRef.current = null
          }
        } else {
          pendingRemapRef.current = null
        }
      } else {
        pendingRemapRef.current = null
      }

      // Track inserted text for dot-repeat
      if (key.backspace || key.delete) {
        if (state.insertedText.length > 0) {
          vimStateRef.current = {
            mode: 'INSERT',
            insertedText: state.insertedText.slice(
              0,
              -(lastGrapheme(state.insertedText).length || 1),
            ),
          }
        }
      } else {
        vimStateRef.current = {
          mode: 'INSERT',
          insertedText: state.insertedText + input,
        }
      }
      textInput.onInput(input, key)
      return
    }

    if (state.mode === 'VISUAL') {
      let cursorMovedOrMutated = false
      const baseCtx: TransitionContext = {
        ...createOperatorContext(cursor, false),
        onUndo: props.onUndo,
        onDotRepeat: replayLastChange,
        wantedColumn: state.wanted,
      }
      const ctx = withWantedTracking(baseCtx, () => {
        cursorMovedOrMutated = true
      })

      const expectsVisualMotion =
        state.command.type === 'idle' || state.command.type === 'count'
      let vimInput = input
      if (key.leftArrow) vimInput = expectsVisualMotion ? 'h' : ''
      else if (key.rightArrow) vimInput = expectsVisualMotion ? 'l' : ''
      else if (key.upArrow) vimInput = expectsVisualMotion ? 'k' : ''
      else if (key.downArrow) vimInput = expectsVisualMotion ? 'j' : ''
      else if (key.return) vimInput = expectsVisualMotion ? 'j' : '\n'
      else if (key.backspace) vimInput = expectsVisualMotion ? 'h' : ''
      else if (key.delete)
        vimInput =
          expectsVisualMotion && state.command.type !== 'count' ? 'x' : ''
      else if (!vimInput || [...vimInput].length > 1) return

      const res = visualTransition(
        state.command,
        vimInput,
        state.anchor,
        state.kind === 'line',
        ctx,
      )
      if (res.execute) {
        res.execute()
      }
      if (res.exitVisual && vimStateRef.current.mode === 'VISUAL') {
        switchToNormalMode()
      } else if (
        vimStateRef.current.mode === 'VISUAL' &&
        (res.next || res.execute || res.wanted !== undefined)
      ) {
        vimStateRef.current = {
          ...state,
          command: res.next ?? { type: 'idle' },
          wanted: resolveWantedColumn(
            res.wanted,
            cursorMovedOrMutated,
            state.wanted,
          ),
        }
      }
      return
    }

    if (state.mode !== 'NORMAL') {
      return
    }

    // densable 2.1.219 #14:
    //   if(j.command.type==="idle"&&!F.shift&&(F.name==="up"||F.name==="down"||F.name==="left"&&z.text==="")){
    //     W.handleKeyDown(F);return
    //   }
    // Empty NORMAL ← must hit textInput left-empty path (onLeftArrowOnEmpty →
    // agent view). Non-empty left / right still map to h/l below. Shift+arrow
    // stays with vim (selection / shift motions), matching densable !F.shift.
    if (
      shouldDelegateVimIdleArrowToTextInput({
        commandType: state.command.type,
        shift: !!key.shift,
        upArrow: !!key.upArrow,
        downArrow: !!key.downArrow,
        leftArrow: !!key.leftArrow,
        text: props.value,
      })
    ) {
      textInput.onInput(input, key)
      return
    }

    let cursorMovedOrMutated = false
    const baseCtx: TransitionContext = {
      ...createOperatorContext(cursor, false),
      onUndo: props.onUndo,
      onDotRepeat: replayLastChange,
      wantedColumn: state.wanted,
      onEnterVisual: (kind, wanted) => {
        vimStateRef.current = {
          mode: 'VISUAL',
          kind,
          anchor: cursor.offset,
          command: { type: 'idle' },
          wanted: wanted ?? state.wanted,
        }
      },
    }
    const ctx = withWantedTracking(baseCtx, () => {
      cursorMovedOrMutated = true
    })

    // Backspace/Delete and arrow keys must not map to motions in literal-char
    // states (`replace`, `find`, `operatorFind`): official 2.1.334 (#480) maps
    // arrows/BS/Del to '' in those states so r<Right> or f<Left> cancels
    // instead of acting as rl / fh.
    const expectsMotion =
      state.command.type === 'idle' ||
      state.command.type === 'count' ||
      state.command.type === 'operator' ||
      state.command.type === 'operatorCount'
    const expectsLiteralChar =
      state.command.type === 'replace' ||
      state.command.type === 'find' ||
      state.command.type === 'operatorFind'

    // Map arrow keys to vim motions in NORMAL mode (except literal-char states)
    let vimInput = input
    if (key.leftArrow) vimInput = expectsLiteralChar ? '' : 'h'
    else if (key.rightArrow) vimInput = expectsLiteralChar ? '' : 'l'
    else if (key.upArrow) vimInput = expectsLiteralChar ? '' : 'k'
    else if (key.downArrow) vimInput = expectsLiteralChar ? '' : 'j'
    else if (expectsMotion && key.backspace) vimInput = 'h'
    else if (expectsMotion && state.command.type !== 'count' && key.delete)
      vimInput = 'x'
    else if (expectsLiteralChar && (key.backspace || key.delete)) vimInput = ''

    const result = transition(state.command, vimInput, ctx)

    if (result.execute) {
      result.execute()
    }

    // Update command state (only if execute didn't switch to INSERT or VISUAL)
    if (
      vimStateRef.current.mode === 'NORMAL' &&
      (result.next || result.execute || result.wanted !== undefined)
    ) {
      vimStateRef.current = {
        mode: 'NORMAL',
        command: result.next ?? { type: 'idle' },
        wanted: resolveWantedColumn(
          result.wanted,
          cursorMovedOrMutated,
          state.wanted,
        ),
      }
    }

    if (
      input === '?' &&
      state.mode === 'NORMAL' &&
      state.command.type === 'idle'
    ) {
      props.onChange('?')
    }

    // Vim NORMAL mode: / opens reverse history search (like Ctrl+R)
    if (
      input === '/' &&
      state.mode === 'NORMAL' &&
      state.command.type === 'idle'
    ) {
      props.onHistorySearch?.()
    }
  }

  const setModeExternal = useCallback(
    (newMode: VimMode) => {
      if (newMode === 'INSERT') {
        vimStateRef.current = { mode: 'INSERT', insertedText: '' }
      } else {
        vimStateRef.current = { mode: 'NORMAL', command: { type: 'idle' } }
      }
      setMode(newMode)
      onModeChange?.(newMode)
    },
    [onModeChange],
  )

  return {
    ...textInput,
    onInput: handleVimInput,
    mode,
    setMode: setModeExternal,
  }
}

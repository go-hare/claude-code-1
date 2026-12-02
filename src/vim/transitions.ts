/**
 * Vim State Transition Table
 *
 * This is the scannable source of truth for state transitions.
 * To understand what happens in any state, look up that state's transition function.
 */

import { resolveMotion } from './motions.js'
import {
  clampVimNormalOffset,
  executeIndent,
  executeJoin,
  executeLineOp,
  executeOpenLine,
  executeOperatorFind,
  executeOperatorG,
  executeOperatorGg,
  executeOperatorMotion,
  executeOperatorTextObj,
  executePaste,
  executeReplace,
  executeSubstitute,
  executeToggleCase,
  executeVisualCase,
  executeVisualOp,
  executeVisualPaste,
  executeVisualReplace,
  executeX,
  type OperatorContext,
} from './operators.js'
import {
  type CommandState,
  FIND_KEYS,
  type FindType,
  isOperatorKey,
  isTextObjScopeKey,
  MAX_VIM_COUNT,
  OPERATORS,
  type Operator,
  SIMPLE_MOTIONS,
  TEXT_OBJ_SCOPES,
  TEXT_OBJ_TYPES,
  type TextObjScope,
  type VisualCommandState,
  type VisualKind,
  type WantedColumn,
} from './types.js'

/**
 * Context passed to transition functions.
 */
export type TransitionContext = OperatorContext & {
  wantedColumn?: WantedColumn | null
  onUndo?: () => void
  onDotRepeat?: () => void
  onEnterVisual?: (kind: VisualKind, wanted?: WantedColumn | null) => void
  onExitVisual?: () => void
}

/**
 * Result of a transition.
 */
export type TransitionResult = {
  next?: CommandState
  execute?: () => void
  wanted?: WantedColumn | null
}

/**
 * Main transition function. Dispatches based on current state type.
 */
export function transition(
  state: CommandState,
  input: string,
  ctx: TransitionContext,
): TransitionResult {
  switch (state.type) {
    case 'idle':
      return fromIdle(input, ctx)
    case 'count':
      return fromCount(state, input, ctx)
    case 'operator':
      return fromOperator(state, input, ctx)
    case 'operatorCount':
      return fromOperatorCount(state, input, ctx)
    case 'operatorFind':
      return fromOperatorFind(state, input, ctx)
    case 'operatorTextObj':
      return fromOperatorTextObj(state, input, ctx)
    case 'find':
      return fromFind(state, input, ctx)
    case 'g':
      return fromG(state, input, ctx)
    case 'operatorG':
      return fromOperatorG(state, input, ctx)
    case 'replace':
      return fromReplace(state, input, ctx)
    case 'indent':
      return fromIndent(state, input, ctx)
  }
}

// ============================================================================
// Shared Input Handling
// ============================================================================

/**
 * Handle input that's valid in both idle and count states.
 * Returns null if input is not recognized.
 */
function handleNormalInput(
  input: string,
  count: number,
  ctx: TransitionContext,
): TransitionResult | null {
  if (isOperatorKey(input)) {
    return { next: { type: 'operator', op: OPERATORS[input], count } }
  }

  if (SIMPLE_MOTIONS.has(input)) {
    if (input === 'j' || input === 'k') {
      return applyVerticalMotion(
        resolveLogicalVerticalMotion(input === 'j', count, ctx),
        ctx,
      )
    }
    return {
      execute: () => {
        const target = resolveMotion(input, ctx.cursor, count)
        ctx.setOffset(clampVimNormalOffset(target, target.offset))
      },
    }
  }

  if (input === 'v' || input === 'V') {
    return {
      execute: () =>
        ctx.onEnterVisual?.(input === 'V' ? 'line' : 'char', ctx.wantedColumn),
    }
  }

  if (FIND_KEYS.has(input)) {
    return { next: { type: 'find', find: input as FindType, count } }
  }

  if (input === 'g') return { next: { type: 'g', count } }
  if (input === 'r') return { next: { type: 'replace', count } }
  if (input === '>' || input === '<') {
    return { next: { type: 'indent', dir: input, count } }
  }
  if (input === '~') {
    return { execute: () => executeToggleCase(count, ctx) }
  }
  if (input === 'x') {
    return { execute: () => executeX(count, ctx) }
  }
  if (input === 's') {
    return { execute: () => executeSubstitute(count, ctx) }
  }
  if (input === 'S') {
    return { execute: () => executeLineOp('change', count, ctx) }
  }
  if (input === 'J') {
    return { execute: () => executeJoin(count, ctx) }
  }
  if (input === 'p' || input === 'P') {
    return { execute: () => executePaste(input === 'p', count, ctx) }
  }
  if (input === 'D') {
    return { execute: () => executeOperatorMotion('delete', '$', 1, ctx) }
  }
  if (input === 'C') {
    return { execute: () => executeOperatorMotion('change', '$', 1, ctx) }
  }
  if (input === 'Y') {
    return { execute: () => executeLineOp('yank', count, ctx) }
  }
  if (input === 'G') {
    return {
      execute: () => {
        // count=1 means no count given, go to last line
        // otherwise go to line N
        if (count === 1) {
          ctx.setOffset(ctx.cursor.startOfLastLine().offset)
        } else {
          ctx.setOffset(ctx.cursor.goToLine(count).offset)
        }
      },
    }
  }
  if (input === '.') {
    return { execute: () => ctx.onDotRepeat?.() }
  }
  if (input === ';' || input === ',') {
    return { execute: () => executeRepeatFind(input === ',', count, ctx) }
  }
  if (input === 'u') {
    return { execute: () => ctx.onUndo?.() }
  }
  if (input === 'i') {
    return { execute: () => ctx.enterInsert(ctx.cursor.offset) }
  }
  if (input === 'I') {
    return {
      execute: () =>
        ctx.enterInsert(ctx.cursor.firstNonBlankInLogicalLine().offset),
    }
  }
  if (input === 'a') {
    return {
      execute: () => {
        const newOffset = ctx.cursor.isAtEnd()
          ? ctx.cursor.offset
          : ctx.cursor.right().offset
        ctx.enterInsert(newOffset)
      },
    }
  }
  if (input === 'A') {
    return {
      execute: () => ctx.enterInsert(ctx.cursor.endOfLogicalLine().offset),
    }
  }
  if (input === 'o') {
    return { execute: () => executeOpenLine('below', ctx) }
  }
  if (input === 'O') {
    return { execute: () => executeOpenLine('above', ctx) }
  }

  return null
}

/**
 * Handle operator input (motion, find, text object scope).
 * Returns null if input is not recognized.
 */
function handleOperatorInput(
  op: Operator,
  count: number,
  input: string,
  ctx: TransitionContext,
): TransitionResult | null {
  if (isTextObjScopeKey(input)) {
    return {
      next: {
        type: 'operatorTextObj',
        op,
        count,
        scope: TEXT_OBJ_SCOPES[input],
      },
    }
  }

  if (FIND_KEYS.has(input)) {
    return {
      next: { type: 'operatorFind', op, count, find: input as FindType },
    }
  }

  if (SIMPLE_MOTIONS.has(input)) {
    return { execute: () => executeOperatorMotion(op, input, count, ctx) }
  }

  if (input === 'G') {
    return { execute: () => executeOperatorG(op, count, ctx) }
  }

  if (input === 'g') {
    return { next: { type: 'operatorG', op, count } }
  }

  return null
}

// ============================================================================
// Transition Functions - One per state type
// ============================================================================

function fromIdle(input: string, ctx: TransitionContext): TransitionResult {
  // 0 is line-start motion, not a count prefix
  if (/[1-9]/.test(input)) {
    return { next: { type: 'count', digits: input } }
  }
  if (input === '0') {
    return {
      execute: () => ctx.setOffset(ctx.cursor.startOfLogicalLine().offset),
    }
  }

  const result = handleNormalInput(input, 1, ctx)
  if (result) return result

  return {}
}

function fromCount(
  state: { type: 'count'; digits: string },
  input: string,
  ctx: TransitionContext,
): TransitionResult {
  if (/[0-9]/.test(input)) {
    const newDigits = state.digits + input
    const count = Math.min(parseInt(newDigits, 10), MAX_VIM_COUNT)
    return { next: { type: 'count', digits: String(count) } }
  }

  const count = parseInt(state.digits, 10)
  const result = handleNormalInput(input, count, ctx)
  if (result) return result

  return { next: { type: 'idle' } }
}

function fromOperator(
  state: { type: 'operator'; op: Operator; count: number },
  input: string,
  ctx: TransitionContext,
): TransitionResult {
  // dd, cc, yy = line operation
  if (input === state.op[0]) {
    return { execute: () => executeLineOp(state.op, state.count, ctx) }
  }

  if (/[0-9]/.test(input)) {
    return {
      next: {
        type: 'operatorCount',
        op: state.op,
        count: state.count,
        digits: input,
      },
    }
  }

  const result = handleOperatorInput(state.op, state.count, input, ctx)
  if (result) return result

  return { next: { type: 'idle' } }
}

function fromOperatorCount(
  state: {
    type: 'operatorCount'
    op: Operator
    count: number
    digits: string
  },
  input: string,
  ctx: TransitionContext,
): TransitionResult {
  if (/[0-9]/.test(input)) {
    const newDigits = state.digits + input
    const parsedDigits = Math.min(parseInt(newDigits, 10), MAX_VIM_COUNT)
    return { next: { ...state, digits: String(parsedDigits) } }
  }

  const motionCount = parseInt(state.digits, 10)
  const effectiveCount = state.count * motionCount
  const result = handleOperatorInput(state.op, effectiveCount, input, ctx)
  if (result) return result

  return { next: { type: 'idle' } }
}

function fromOperatorFind(
  state: {
    type: 'operatorFind'
    op: Operator
    count: number
    find: FindType
  },
  input: string,
  ctx: TransitionContext,
): TransitionResult {
  // Official 2.1.334 (#480) `Tn`: arrow/BS/Del arrive as empty input and cancel
  // the pending find instead of mapping to h/l/k/j.
  if (input === '') return { next: { type: 'idle' } }
  return {
    execute: () => {
      ctx.setLastFind(state.find, input)
      executeOperatorFind(state.op, state.find, input, state.count, ctx)
    },
  }
}

function fromOperatorTextObj(
  state: {
    type: 'operatorTextObj'
    op: Operator
    count: number
    scope: TextObjScope
  },
  input: string,
  ctx: TransitionContext,
): TransitionResult {
  if (TEXT_OBJ_TYPES.has(input)) {
    return {
      execute: () =>
        executeOperatorTextObj(state.op, state.scope, input, state.count, ctx),
    }
  }
  return { next: { type: 'idle' } }
}

function fromFind(
  state: { type: 'find'; find: FindType; count: number },
  input: string,
  ctx: TransitionContext,
): TransitionResult {
  // Official 2.1.334 (#480) `Rn`: empty input (arrow keys/BS/Del) cancels find.
  if (input === '') return { next: { type: 'idle' } }
  return {
    execute: () => {
      ctx.setLastFind(state.find, input)
      const result = ctx.cursor.findCharacter(input, state.find, state.count)
      if (result !== null) {
        ctx.setOffset(result)
      }
    },
  }
}

function fromG(
  state: { type: 'g'; count: number },
  input: string,
  ctx: TransitionContext,
): TransitionResult {
  if (input === 'j' || input === 'k') {
    return {
      execute: () => {
        const target = resolveMotion(`g${input}`, ctx.cursor, state.count)
        ctx.setOffset(target.offset)
      },
    }
  }
  if (input === 'g') {
    // If count provided (e.g., 5gg), go to that line. Otherwise go to first line.
    if (state.count > 1) {
      return {
        execute: () => {
          const lines = ctx.text.split('\n')
          const targetLine = Math.min(state.count - 1, lines.length - 1)
          let offset = 0
          for (let i = 0; i < targetLine; i++) {
            offset += (lines[i]?.length ?? 0) + 1 // +1 for newline
          }
          ctx.setOffset(offset)
        },
      }
    }
    return {
      execute: () => ctx.setOffset(ctx.cursor.startOfFirstLine().offset),
    }
  }
  return { next: { type: 'idle' } }
}

function fromOperatorG(
  state: { type: 'operatorG'; op: Operator; count: number },
  input: string,
  ctx: TransitionContext,
): TransitionResult {
  if (input === 'j' || input === 'k') {
    return {
      execute: () =>
        executeOperatorMotion(state.op, `g${input}`, state.count, ctx),
    }
  }
  if (input === 'g') {
    return { execute: () => executeOperatorGg(state.op, state.count, ctx) }
  }
  // Any other input cancels the operator
  return { next: { type: 'idle' } }
}

function fromReplace(
  state: { type: 'replace'; count: number },
  input: string,
  ctx: TransitionContext,
): TransitionResult {
  // Backspace/Delete arrive as empty input in literal-char states. In vim,
  // r<BS> cancels the replace; without this guard, executeReplace("") would
  // delete the character under the cursor instead.
  if (input === '') return { next: { type: 'idle' } }
  return { execute: () => executeReplace(input, state.count, ctx) }
}

function fromIndent(
  state: { type: 'indent'; dir: '>' | '<'; count: number },
  input: string,
  ctx: TransitionContext,
): TransitionResult {
  if (input === state.dir) {
    return { execute: () => executeIndent(state.dir, state.count, ctx) }
  }
  return { next: { type: 'idle' } }
}

// ============================================================================
// Helper functions for special commands
// ============================================================================

function executeRepeatFind(
  reverse: boolean,
  count: number,
  ctx: TransitionContext,
): void {
  const lastFind = ctx.getLastFind()
  if (!lastFind) return

  // Determine the effective find type based on reverse
  let findType = lastFind.type
  if (reverse) {
    // Flip the direction
    const flipMap: Record<FindType, FindType> = {
      f: 'F',
      F: 'f',
      t: 'T',
      T: 't',
    }
    findType = flipMap[findType]
  }

  // Official 2.1.334 (#480) `zt`: after `t`/`T`, cursor sits right before/after
  // the matched char so findCharacter(..., 1) returns cursor.offset; advance
  // count to 2 when count === 1 so `;` moves to the next match like Vim.
  const stuckOnTill =
    (findType === 't' || findType === 'T') &&
    ctx.cursor.findCharacter(lastFind.char, findType, 1) === ctx.cursor.offset
  const result = ctx.cursor.findCharacter(
    lastFind.char,
    findType,
    stuckOnTill && count === 1 ? 2 : count,
  )
  if (result !== null) {
    ctx.setOffset(result)
  }
}

// ============================================================================
// Vertical Motion Preferred Column & Visual Mode (densable 2.1.292-295)
// ============================================================================

function getWantedColumn(
  cursor: TransitionContext['cursor'],
  wanted?: WantedColumn | null,
): number {
  if (
    wanted &&
    wanted.offset === cursor.offset &&
    wanted.text === cursor.text
  ) {
    return wanted.column
  }
  const lineStart = cursor.startOfLogicalLine().offset
  const lineText = cursor.text.slice(lineStart, cursor.offset)
  return cursor.measuredText.stringIndexToDisplayWidth(
    lineText,
    lineText.length,
  )
}

function resolveLogicalVerticalMotion(
  down: boolean,
  count: number,
  ctx: TransitionContext,
): { offset: number | null; column: number } {
  const { cursor } = ctx
  const text = cursor.text
  const currentLineStart = cursor.startOfLogicalLine().offset
  const column = getWantedColumn(cursor, ctx.wantedColumn)
  let lineStart = currentLineStart

  for (let i = 0; i < count; i++) {
    if (down) {
      const nl = text.indexOf('\n', lineStart)
      if (nl === -1) break
      lineStart = nl + 1
    } else {
      if (lineStart === 0) break
      lineStart =
        lineStart === 1 ? 0 : text.lastIndexOf('\n', lineStart - 2) + 1
    }
  }

  if (lineStart === currentLineStart) {
    return { offset: null, column }
  }

  const nextNl = text.indexOf('\n', lineStart)
  const lineEnd = nextNl === -1 ? text.length : nextNl
  const lineText = text.slice(lineStart, lineEnd)
  const rel = cursor.measuredText.displayWidthToStringIndex(lineText, column)
  const rawOffset = lineStart + rel
  return { offset: rawOffset, column }
}

function applyVerticalMotion(
  move: { offset: number | null; column: number | null },
  ctx: TransitionContext,
): TransitionResult {
  if (move.offset === null) {
    return { next: { type: 'idle' } }
  }
  const clamped = clampVimNormalOffset(ctx.cursor, move.offset)
  if (clamped === ctx.cursor.offset) {
    return { next: { type: 'idle' } }
  }
  return {
    execute: () => ctx.setOffset(clamped),
    wanted:
      move.column === null
        ? null
        : { column: move.column, offset: clamped, text: ctx.cursor.text },
  }
}

export type VisualTransitionResult = {
  next?: VisualCommandState
  execute?: () => void
  exitVisual?: boolean
  wanted?: WantedColumn | null
}

/**
 * State transitions for VISUAL / VISUAL LINE mode (`V` + `d`, etc.).
 */
export function visualTransition(
  state: VisualCommandState,
  input: string,
  anchor: number,
  linewise: boolean,
  ctx: TransitionContext,
): VisualTransitionResult {
  if (state.type === 'count') {
    if (/[0-9]/.test(input)) {
      const count = Math.min(parseInt(state.digits + input, 10), MAX_VIM_COUNT)
      return { next: { type: 'count', digits: String(count) } }
    }
    const count = parseInt(state.digits, 10)
    const res = handleVisualInput(input, count, anchor, linewise, ctx)
    return res ?? { next: { type: 'idle' } }
  }

  if (state.type === 'find') {
    if (input === '') return { next: { type: 'idle' } }
    return {
      execute: () => {
        ctx.setLastFind(state.find, input)
        const result = ctx.cursor.findCharacter(input, state.find, state.count)
        if (result !== null) {
          ctx.setOffset(result)
        }
      },
      next: { type: 'idle' },
    }
  }

  if (state.type === 'replace') {
    if (input === '') return { next: { type: 'idle' } }
    return {
      execute: () => executeVisualReplace(input, anchor, ctx, linewise),
      exitVisual: true,
    }
  }

  if (/[1-9]/.test(input)) {
    return { next: { type: 'count', digits: input } }
  }

  const res = handleVisualInput(input, 1, anchor, linewise, ctx)
  return res ?? {}
}

function handleVisualInput(
  input: string,
  count: number,
  anchor: number,
  linewise: boolean,
  ctx: TransitionContext,
): VisualTransitionResult | null {
  if (isOperatorKey(input)) {
    const op = OPERATORS[input]
    return {
      execute: () => executeVisualOp(op, anchor, ctx, linewise),
      exitVisual: op !== 'change',
    }
  }
  if (input === 'x' || input === 'X') {
    return {
      execute: () =>
        executeVisualOp('delete', anchor, ctx, linewise || input === 'X'),
      exitVisual: true,
    }
  }
  if (input === 's' || input === 'S') {
    return {
      execute: () =>
        executeVisualOp('change', anchor, ctx, linewise || input === 'S'),
      exitVisual: false,
    }
  }
  if (input === 'r') {
    return { next: { type: 'replace' } }
  }
  if (input === '~' || input === 'u' || input === 'U') {
    const caseOp = input === 'u' ? 'lower' : input === 'U' ? 'upper' : 'toggle'
    return {
      execute: () => executeVisualCase(caseOp, anchor, ctx, linewise),
      exitVisual: true,
    }
  }
  if (input === ';' || input === ',') {
    return {
      execute: () => executeRepeatFind(input === ',', count, ctx),
      next: { type: 'idle' },
    }
  }
  if (input === 'p' || input === 'P') {
    if (!ctx.getRegister()) {
      return { next: { type: 'idle' } }
    }
    return {
      execute: () => executeVisualPaste(anchor, ctx, linewise),
      exitVisual: true,
    }
  }
  if (SIMPLE_MOTIONS.has(input)) {
    if (input === 'j' || input === 'k') {
      const move = resolveLogicalVerticalMotion(input === 'j', count, ctx)
      const res = applyVerticalMotion(move, ctx)
      return {
        execute: res.execute,
        next: { type: 'idle' },
        wanted: res.wanted,
      }
    }
    return {
      execute: () => {
        const target = resolveMotion(input, ctx.cursor, count)
        ctx.setOffset(clampVimNormalOffset(target, target.offset))
      },
      next: { type: 'idle' },
    }
  }
  if (FIND_KEYS.has(input)) {
    return { next: { type: 'find', find: input as FindType, count } }
  }
  if (input === '0') {
    return {
      execute: () => ctx.setOffset(ctx.cursor.startOfLogicalLine().offset),
      next: { type: 'idle' },
    }
  }
  return null
}

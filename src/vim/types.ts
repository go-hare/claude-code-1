/**
 * Vim Mode State Machine Types
 *
 * This file defines the complete state machine for vim input handling.
 * The types ARE the documentation - reading them tells you how the system works.
 *
 * State Diagram:
 * ```
 *                              VimState
 *   ┌──────────────────────────────┬──────────────────────────────────────┐
 *   │  INSERT                      │  NORMAL                              │
 *   │  (tracks insertedText)       │  (CommandState machine)              │
 *   │                              │                                      │
 *   │                              │  idle ──┬─[d/c/y]──► operator        │
 *   │                              │         ├─[1-9]────► count           │
 *   │                              │         ├─[fFtT]───► find            │
 *   │                              │         ├─[g]──────► g               │
 *   │                              │         ├─[r]──────► replace         │
 *   │                              │         └─[><]─────► indent          │
 *   │                              │                                      │
 *   │                              │  operator ─┬─[motion]──► execute     │
 *   │                              │            ├─[0-9]────► operatorCount│
 *   │                              │            ├─[ia]─────► operatorTextObj
 *   │                              │            └─[fFtT]───► operatorFind │
 *   └──────────────────────────────┴──────────────────────────────────────┘
 * ```
 */

// ============================================================================
// Core Types
// ============================================================================

import { getBootstrapSession, RootSessionSlot } from '../utils/sessionRoot.js'

export type Operator = 'delete' | 'change' | 'yank'

export type FindType = 'f' | 'F' | 't' | 'T'

export type TextObjScope = 'inner' | 'around'

// ============================================================================
// State Machine Types
// ============================================================================

/**
 * Complete vim state. Mode determines what data is tracked.
 *
 * INSERT mode: Track text being typed (for dot-repeat)
 * NORMAL mode: Track command being parsed (state machine)
 */
export type WantedColumn = {
  column: number
  offset: number
  text: string
}

export type VisualKind = 'char' | 'line'

export type VisualCommandState =
  | { type: 'idle' }
  | { type: 'count'; digits: string }
  | { type: 'find'; find: FindType; count: number }
  | { type: 'g'; count: number }
  | { type: 'textObj'; scope: TextObjScope }
  | { type: 'replace' }

export type VimState =
  | { mode: 'INSERT'; insertedText: string }
  | { mode: 'NORMAL'; command: CommandState; wanted?: WantedColumn | null }
  | {
      mode: 'VISUAL'
      kind: VisualKind
      anchor: number
      command: VisualCommandState
      wanted?: WantedColumn | null
    }

/**
 * Command state machine for NORMAL mode.
 *
 * Each state knows exactly what input it's waiting for.
 * TypeScript ensures exhaustive handling in switches.
 */
export type CommandState =
  | { type: 'idle' }
  | { type: 'count'; digits: string }
  | { type: 'operator'; op: Operator; count: number }
  | { type: 'operatorCount'; op: Operator; count: number; digits: string }
  | { type: 'operatorFind'; op: Operator; count: number; find: FindType }
  | {
      type: 'operatorTextObj'
      op: Operator
      count: number
      scope: TextObjScope
    }
  | { type: 'find'; find: FindType; count: number }
  | { type: 'g'; count: number }
  | { type: 'operatorG'; op: Operator; count: number }
  | { type: 'replace'; count: number }
  | { type: 'indent'; dir: '>' | '<'; count: number }

/**
 * Persistent state that survives across commands.
 * This is the "memory" of vim - what gets recalled for repeats and pastes.
 */
export type PersistentState = {
  lastChange: RecordedChange | null
  lastFind: { type: FindType; char: string } | null
  register: string
  registerIsLinewise: boolean
}

/**
 * Recorded change for dot-repeat.
 * Captures everything needed to replay a command.
 *
 * densable 2.1.216: change-operators may carry `insertedText` (typed after `c`);
 * `paste` records p/P; `visualChange` records visual-mode change + insert.
 */
export type RecordedChange =
  | { type: 'insert'; text: string }
  | {
      type: 'operator'
      op: Operator
      motion: string
      count: number
      insertedText?: string
    }
  | {
      type: 'operatorTextObj'
      op: Operator
      objType: string
      scope: TextObjScope
      count: number
      insertedText?: string
    }
  | {
      type: 'operatorFind'
      op: Operator
      find: FindType
      char: string
      count: number
      insertedText?: string
    }
  | { type: 'replace'; char: string; count: number }
  | { type: 'x'; count: number }
  | { type: 'substitute'; count: number; insertedText?: string }
  | { type: 'toggleCase'; count: number }
  | { type: 'indent'; dir: '>' | '<'; count: number }
  | { type: 'openLine'; direction: 'above' | 'below' }
  | { type: 'join'; count: number }
  | { type: 'paste'; after: boolean; count: number }
  | {
      type: 'visualOp'
      op: Operator
      span: number
      linewise: boolean
    }
  | {
      type: 'visualReplace'
      char: string
      span: number
      linewise: boolean
    }
  | {
      type: 'visualCase'
      caseOp: 'upper' | 'lower' | 'toggle'
      span: number
      linewise: boolean
    }
  | {
      type: 'visualChange'
      from: number
      to: number
      linewise: boolean
      text: string
    }
  | {
      type: 'visualPaste'
      content: string
      registerLinewise: boolean
      selectionEndsLine: boolean
      selectionOnOneLine: boolean
      span: number
      linewise: boolean
    }

/**
 * densable Poa — operators that enter INSERT (change / openLine / substitute).
 * Used so Esc after `c` merges typed text into lastChange instead of overwriting.
 */
export function isChangeOperatorRecord(
  change: RecordedChange | null | undefined,
): boolean {
  if (!change) return false
  switch (change.type) {
    case 'openLine':
    case 'substitute':
      return true
    case 'operator':
    case 'operatorFind':
    case 'operatorTextObj':
    case 'visualOp':
      return change.op === 'change'
    default:
      return false
  }
}

// ============================================================================
// Key Groups - Named constants, no magic strings
// ============================================================================

export const OPERATORS = {
  d: 'delete',
  c: 'change',
  y: 'yank',
} as const satisfies Record<string, Operator>

export function isOperatorKey(key: string): key is keyof typeof OPERATORS {
  return key in OPERATORS
}

export const SIMPLE_MOTIONS = new Set([
  'h',
  'l',
  'j',
  'k', // Basic movement
  'w',
  'b',
  'e',
  'W',
  'B',
  'E', // Word motions
  '0',
  '^',
  '$', // Line positions
  '%', // Matching bracket
])

export const FIND_KEYS = new Set(['f', 'F', 't', 'T'])

export const TEXT_OBJ_SCOPES = {
  i: 'inner',
  a: 'around',
} as const satisfies Record<string, TextObjScope>

export function isTextObjScopeKey(
  key: string,
): key is keyof typeof TEXT_OBJ_SCOPES {
  return key in TEXT_OBJ_SCOPES
}

export const TEXT_OBJ_TYPES = new Set([
  'w',
  'W', // Word/WORD
  '"',
  "'",
  '`', // Quotes
  '(',
  ')',
  'b', // Parens
  '[',
  ']', // Brackets
  '{',
  '}',
  'B', // Braces
  '<',
  '>', // Angle brackets
])

export const MAX_VIM_COUNT = 10000

// ============================================================================
// State Factories
// ============================================================================

export function createInitialVimState(): VimState {
  return { mode: 'INSERT', insertedText: '' }
}

/**
 * densable 2.1.221 #20 gold (`jLf` / `vES` / `Ft.vimSharedState`):
 * Shared across PromptInput unmount/remount when dialogs take focus.
 * Fields: lastFind + register + registerIsLinewise. lastChange stays per-mount.
 */
export type VimSharedState = {
  lastFind: PersistentState['lastFind']
  register: string
  registerIsLinewise: boolean
}

const vimSharedStateSlot = new RootSessionSlot<{
  vimSharedState: VimSharedState | null
}>(() => ({ vimSharedState: null }))

/** densable `vES` — lazy per-root-session singleton; subsequent mounts reuse the same object. */
export function getOrCreateVimSharedState(): VimSharedState {
  const slot = vimSharedStateSlot.of(getBootstrapSession())
  if (slot.vimSharedState) return slot.vimSharedState
  // densable jLf()
  slot.vimSharedState = {
    lastFind: null,
    register: '',
    registerIsLinewise: false,
  }
  return slot.vimSharedState
}

/**
 * Per-mount PersistentState: lastChange is fresh; register/lastFind alias the
 * session singleton so setRegister/setLastFind survive dialog remounts.
 */
export function createInitialPersistentState(): PersistentState {
  const shared = getOrCreateVimSharedState()
  return {
    lastChange: null,
    get lastFind() {
      return shared.lastFind
    },
    set lastFind(v) {
      shared.lastFind = v
    },
    get register() {
      return shared.register
    },
    set register(v) {
      shared.register = v
    },
    get registerIsLinewise() {
      return shared.registerIsLinewise
    },
    set registerIsLinewise(v) {
      shared.registerIsLinewise = v
    },
  }
}

/** Test / reset helper — not a product API. */
export function resetSessionYankRegisterForTests(): void {
  const slot = vimSharedStateSlot.peek(getBootstrapSession())
  if (slot) slot.vimSharedState = null
}

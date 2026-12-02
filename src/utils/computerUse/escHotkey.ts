import { logForDebugging } from '../debug.js'
import { getActiveSessionFromAls, runWithSession } from '../sessionHost.js'
import { releasePump, retainPump } from './drainRunLoop.js'
import { requireComputerUseSwift } from './swiftLoader.js'

/**
 * Official 2.1.334 (#39, gold `w = 500`): suppress between-calls Escape for
 * 500ms after Claude itself synthesized an Escape key press so the CGEventTap
 * echo cannot stop Claude's own turn.
 */
export const OWN_ESCAPE_SUPPRESS_MS = 500

/**
 * Official 2.1.334 (#39, gold `F = "\x1B[27u"`): CSI-u Escape sequence injected
 * onto stdin when Claude Code's own terminal window is focused between calls.
 */
export const CSI_U_ESCAPE = '\x1b[27u'

export type TerminalFocusState = 'focused' | 'unfocused' | 'unknown'

export type EscapeBetweenCallsOutcome =
  | 'after_own_escape'
  | 'passed_to_prompt'
  | 'asked_turn_to_stop'
  | 'no_turn_to_stop'
  | 'input_not_read'
  | 'pressed_elsewhere'

export type HandleEscapeBetweenCallsOptions = {
  frontmostBundleId: string | undefined
  terminalBundleId: string | null | undefined
  terminalFocusState?: TerminalFocusState
  allowedBundleIds: readonly string[]
  isSubagent?: boolean
  hasActiveTurn: boolean
  onStopTurn: () => void
  stdinStream?: Pick<NodeJS.ReadStream, 'listenerCount' | 'unshift'> | null
  nowMs?: number
}

/**
 * Global Escape → abort. Mirrors Cowork's `escAbort.ts` but without Electron:
 * CGEventTap via `@ant/computer-use-swift`. While registered, Escape is
 * consumed system-wide (PI defense — a prompt-injected action can't dismiss
 * a dialog with Escape).
 *
 * Lifecycle: register on fresh lock acquire (`wrapper.tsx` `acquireCuLock`),
 * unregister on lock release (`cleanup.ts`). The tap's CFRunLoopSource sits
 * in .defaultMode on CFRunLoopGetMain(), so we hold a drainRunLoop pump
 * retain for the registration's lifetime — same refcounted setInterval as
 * the `@MainActor` methods.
 *
 * `notifyExpectedEscape()` punches a hole for model-synthesized Escapes: the
 * executor's `key("escape")` calls it before posting the CGEvent. Swift
 * schedules a 100ms decay so a CGEvent that never reaches the tap callback
 * doesn't eat the next user ESC.
 */

type SwiftWithHotkey = {
  hotkey?: {
    registerEscape: (onEscape: () => void) => boolean
    unregister: () => void
    notifyExpectedEscape: () => void
  }
}

// Process-global: macOS CGEventTap on CFRunLoopGetMain() is a single native
// OS tap owned by the process. Callback re-enters the registering caller's ALS
// session via capturedSession / runWithSession.
let registered = false
let lastOwnEscapeAt: number | undefined

function getSwiftHotkey(): SwiftWithHotkey['hotkey'] {
  return (requireComputerUseSwift() as unknown as SwiftWithHotkey).hotkey
}

export function getLastOwnEscapeAt(): number | undefined {
  return lastOwnEscapeAt
}

export function recordOwnEscapeTimestamp(nowMs = performance.now()): void {
  lastOwnEscapeAt = nowMs
}

export function _resetEscHotkeyStateForTesting(): void {
  lastOwnEscapeAt = undefined
}

/**
 * Official 2.1.334 (#39, gold `U(e)` in chunk-ffc562dk.js): handle an Esc key
 * press arriving between computer-use tool calls (`callsInFlight === 0`).
 *
 * - Within 500ms of Claude's own synthesized Escape → ignore (`after_own_escape`).
 * - When Claude Code's terminal window is frontmost and focused with a readable
 *   stdin listener → pass CSI-u Escape (`\x1b[27u`) to the prompt.
 * - When an allowed app is frontmost, OR Claude Code's terminal is frontmost
 *   with unknown focus state (e.g. popup/modal) → stop computer use by aborting
 *   the active turn (`asked_turn_to_stop`).
 */
export function handleEscapeBetweenCalls(
  opts: HandleEscapeBetweenCallsOptions,
): EscapeBetweenCallsOutcome {
  const now = opts.nowMs ?? performance.now()
  const elapsed = now - (lastOwnEscapeAt ?? -Infinity)
  if (elapsed < OWN_ESCAPE_SUPPRESS_MS) {
    logForDebugging(
      `[cu-esc] escape between calls: did nothing (Claude pressed Esc ${Math.round(elapsed)} ms ago)`,
    )
    return 'after_own_escape'
  }

  const frontmost = opts.frontmostBundleId
  const isFrontTerminal =
    frontmost !== undefined &&
    opts.terminalBundleId !== null &&
    opts.terminalBundleId !== undefined &&
    frontmost === opts.terminalBundleId
  const focusState: TerminalFocusState = opts.terminalFocusState ?? 'unknown'
  const isFocusedTerminal = isFrontTerminal && focusState === 'focused'
  const stdin =
    opts.stdinStream === undefined ? process.stdin : opts.stdinStream

  if (
    isFocusedTerminal &&
    stdin !== null &&
    stdin.listenerCount('readable') > 0
  ) {
    logForDebugging('[cu-esc] escape between calls: passed to the prompt')
    stdin.unshift(CSI_U_ESCAPE)
    return 'passed_to_prompt'
  }

  const isAllowedOrTerminal =
    (frontmost !== undefined && opts.allowedBundleIds.includes(frontmost)) ||
    (isFrontTerminal && focusState === 'unknown')

  if (isAllowedOrTerminal && !opts.isSubagent && opts.hasActiveTurn) {
    logForDebugging('[cu-esc] escape between calls: asked the turn to stop')
    opts.onStopTurn()
    return 'asked_turn_to_stop'
  }

  const reason: EscapeBetweenCallsOutcome = isAllowedOrTerminal
    ? 'no_turn_to_stop'
    : isFocusedTerminal
      ? 'input_not_read'
      : 'pressed_elsewhere'
  logForDebugging(`[cu-esc] escape between calls: did nothing (${reason})`)
  return reason
}

export function registerEscHotkey(onEscape: () => void): boolean {
  if (process.platform !== 'darwin') return false
  if (registered) return true
  const capturedSession = getActiveSessionFromAls()
  const wrappedOnEscape = (): void => {
    if (
      capturedSession !== undefined &&
      getActiveSessionFromAls() !== capturedSession
    ) {
      runWithSession(capturedSession, onEscape)
    } else {
      onEscape()
    }
  }
  if (!getSwiftHotkey()?.registerEscape(wrappedOnEscape)) {
    // CGEvent.tapCreate failed — typically missing Accessibility permission.
    // CU still works, just without ESC abort. Mirrors Cowork's escAbort.ts:81.
    logForDebugging('[cu-esc] registerEscape returned false', { level: 'warn' })
    return false
  }
  retainPump()
  registered = true
  logForDebugging('[cu-esc] registered')
  return true
}

export function unregisterEscHotkey(): void {
  if (!registered) return
  try {
    getSwiftHotkey()?.unregister()
  } finally {
    releasePump()
    registered = false
    lastOwnEscapeAt = undefined
    logForDebugging('[cu-esc] unregistered')
  }
}

export function notifyExpectedEscape(): void {
  lastOwnEscapeAt = performance.now()
  if (!registered) return
  getSwiftHotkey()?.notifyExpectedEscape()
}

/**
 * Hook event system for broadcasting hook execution events.
 *
 * This module provides a generic event system that is separate from the
 * main message stream. Handlers can register to receive events and decide
 * what to do with them (e.g., convert to SDK messages, log, etc.).
 */

import { HOOK_EVENTS } from 'src/entrypoints/sdk/coreTypes.js'

import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import { getPendingStdoutBytes } from '../process.js'
import { getBootstrapSessionHost } from '../sessionHost.js'

/** Official 2.1.332/333 (#14, #235): backpressure thresholds for hook progress & debug logs. */
export const HOOK_PROGRESS_BACKPRESSURE_OUTPUT_CHARS = 1_000_000
export const HOOK_PROGRESS_BACKPRESSURE_STDOUT_BYTES = 16_777_216
const HOOK_DEBUG_LOG_MAX_CHARS = 4_000_000

/**
 * Hook events that are always emitted regardless of the includeHookEvents
 * option. These are low-noise lifecycle events that were in the original
 * allowlist and are backwards-compatible.
 */
const ALWAYS_EMITTED_HOOK_EVENTS = ['SessionStart', 'Setup'] as const

const MAX_PENDING_EVENTS = 100

export type HookStartedEvent = {
  type: 'started'
  hookId: string
  hookName: string
  hookEvent: string
}

export type HookProgressEvent = {
  type: 'progress'
  hookId: string
  hookName: string
  hookEvent: string
  stdout: string
  stderr: string
  output: string
}

export type HookResponseEvent = {
  type: 'response'
  hookId: string
  hookName: string
  hookEvent: string
  output: string
  stdout: string
  stderr: string
  exitCode?: number
  outcome: 'success' | 'error' | 'cancelled'
  /** Official 2.1.345 (#361): set on failing/unfinished PreToolUse hook responses. */
  unchecked_tool_call?: boolean
}

export type HookExecutionEvent =
  | HookStartedEvent
  | HookProgressEvent
  | HookResponseEvent
export type HookEventHandler = (event: HookExecutionEvent) => void

type HostHookEventState = {
  pendingEvents: HookExecutionEvent[]
  eventHandler: HookEventHandler | null
  allHookEventsEnabled: boolean
  stopStartAndEndEnabled: boolean
}

const hookEventStateByHost = new WeakMap<object, HostHookEventState>()

function getHostHookEventState(): HostHookEventState {
  const host = getBootstrapSessionHost()
  let state = hookEventStateByHost.get(host)
  if (!state) {
    state = {
      pendingEvents: [],
      eventHandler: null,
      allHookEventsEnabled: false,
      stopStartAndEndEnabled: false,
    }
    hookEventStateByHost.set(host, state)
  }
  return state
}

export function registerHookEventHandler(
  handler: HookEventHandler | null,
): void {
  const state = getHostHookEventState()
  state.eventHandler = handler
  if (handler && state.pendingEvents.length > 0) {
    for (const event of state.pendingEvents.splice(0)) {
      handler(event)
    }
  }
}

function emitToState(
  state: HostHookEventState,
  event: HookExecutionEvent,
): void {
  if (state.eventHandler) {
    state.eventHandler(event)
  } else {
    state.pendingEvents.push(event)
    if (state.pendingEvents.length > MAX_PENDING_EVENTS) {
      state.pendingEvents.shift()
    }
  }
}

function emit(event: HookExecutionEvent): void {
  emitToState(getHostHookEventState(), event)
}

function shouldEmitForState(
  state: HostHookEventState,
  hookEvent: string,
): boolean {
  if ((ALWAYS_EMITTED_HOOK_EVENTS as readonly string[]).includes(hookEvent)) {
    return true
  }
  return (
    state.allHookEventsEnabled &&
    (HOOK_EVENTS as readonly string[]).includes(hookEvent)
  )
}

function shouldEmit(hookEvent: string): boolean {
  return shouldEmitForState(getHostHookEventState(), hookEvent)
}

function shouldEmitStartAndEndForState(
  state: HostHookEventState,
  hookEvent: string,
): boolean {
  if (shouldEmitForState(state, hookEvent)) return true
  if (
    hookEvent === 'Stop' &&
    (state.stopStartAndEndEnabled ||
      isEnvTruthy(process.env.CLAUDE_CODE_EMIT_STOP_HOOK_EVENTS))
  ) {
    return true
  }
  return false
}

function shouldEmitStartAndEnd(hookEvent: string): boolean {
  return shouldEmitStartAndEndForState(getHostHookEventState(), hookEvent)
}

export function emitHookStarted(
  hookId: string,
  hookName: string,
  hookEvent: string,
): void {
  if (!shouldEmitStartAndEnd(hookEvent)) return

  emit({
    type: 'started',
    hookId,
    hookName,
    hookEvent,
  })
}

export function emitHookProgress(data: {
  hookId: string
  hookName: string
  hookEvent: string
  stdout: string
  stderr: string
  output: string
}): void {
  if (!shouldEmit(data.hookEvent)) return

  emit({
    type: 'progress',
    ...data,
  })
}

export function startHookProgressInterval(params: {
  hookId: string
  hookName: string
  hookEvent: string
  getOutput: () => Promise<{ stdout: string; stderr: string; output: string }>
  intervalMs?: number
}): () => void {
  const hostState = getHostHookEventState()
  if (!shouldEmitForState(hostState, params.hookEvent)) return () => {}

  let lastEmittedOutput = ''
  let stopped = false
  const interval = setInterval(() => {
    if (stopped) return
    if (
      lastEmittedOutput.length > HOOK_PROGRESS_BACKPRESSURE_OUTPUT_CHARS &&
      getPendingStdoutBytes() > HOOK_PROGRESS_BACKPRESSURE_STDOUT_BYTES
    ) {
      return
    }
    void params
      .getOutput()
      .then(({ stdout, stderr, output }) => {
        if (stopped) return
        if (output === lastEmittedOutput) return
        lastEmittedOutput = output
        if (!shouldEmitForState(hostState, params.hookEvent)) return
        emitToState(hostState, {
          type: 'progress',
          hookId: params.hookId,
          hookName: params.hookName,
          hookEvent: params.hookEvent,
          stdout,
          stderr,
          output,
        })
      })
      .catch(err => {
        logForDebugging(
          `Hook progress poll failed (${params.hookName}): ${err instanceof Error ? err.message : String(err)}`,
        )
      })
  }, params.intervalMs ?? 1000)
  interval.unref()

  return () => {
    stopped = true
    clearInterval(interval)
  }
}

export function emitHookResponse(data: {
  hookId: string
  hookName: string
  hookEvent: string
  output: string
  stdout: string
  stderr: string
  exitCode?: number
  outcome: 'success' | 'error' | 'cancelled'
  unchecked_tool_call?: boolean
}): void {
  // Log hook output to debug log, suppressing multi-MB payloads (#14/#235)
  const outputToLog = data.stdout || data.stderr || data.output
  if (outputToLog) {
    const logged =
      outputToLog.length > HOOK_DEBUG_LOG_MAX_CHARS
        ? `output not logged: it has ${outputToLog.length} characters`
        : outputToLog
    logForDebugging(
      `Hook ${data.hookName} (${data.hookEvent}) ${data.outcome}:\n${logged}`,
      { level: data.outcome === 'error' ? 'error' : 'debug' },
    )
  }

  if (!shouldEmitStartAndEnd(data.hookEvent)) return

  emit({
    type: 'response',
    ...data,
  })
}

/**
 * Enable emission of all hook event types (beyond SessionStart and Setup).
 * Called when the SDK `includeHookEvents` option is set or when running
 * in CLAUDE_CODE_REMOTE mode.
 */
export function setAllHookEventsEnabled(enabled: boolean): void {
  getHostHookEventState().allHookEventsEnabled = enabled
}

/**
 * Official 2.1.334 (`chunk-gd6s5pqh.js @1030057` `X6l`): latch emission of
 * `Stop` hook `hook_started` / `hook_response` events when
 * `CLAUDE_CODE_EMIT_STOP_HOOK_EVENTS` is truthy and clear the env var so
 * child processes do not inherit it.
 */
export function enableStopHookEventsFromEnv(): void {
  if (isEnvTruthy(process.env.CLAUDE_CODE_EMIT_STOP_HOOK_EVENTS)) {
    getHostHookEventState().stopStartAndEndEnabled = true
  }
  delete process.env.CLAUDE_CODE_EMIT_STOP_HOOK_EVENTS
}

export function clearHookEventState(): void {
  const state = getHostHookEventState()
  state.eventHandler = null
  state.pendingEvents.length = 0
  state.allHookEventsEnabled = false
  state.stopStartAndEndEnabled = false
}

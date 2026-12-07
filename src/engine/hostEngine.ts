/**
 * densable 2.1.218 #11 — in-process host engine closed-gate (S8o family).
 *
 * densable symbols (SEA 2.1.218):
 *   S8o({run, queryParams, onCommandLifecycle, ...})
 *   Ye()  — close: ae=true; H.done()
 *   Ke()  — intent dispatch; turn after close → drop + warn
 *   Me()  — drain turn queue H
 *   Ne()  — yield* Me(); finally cancel in-flight + discard remaining L
 *   Ae/Ie — command_lifecycle emit
 *   Y6o(e,t) / WEo / qdt / fRs — turn-end completed vs cancelled
 *
 * This module ports the **closed-gate + intent queue + lifecycle** control
 * plane 1:1. Turn *body* is injected via `runTurn` (densable `run` +
 * `queryParams` composition) and shared by both REPL (`replHostEngine.ts`)
 * and QueryEngine / print (`queryEngineHostAdapter.ts`).
 */

import { randomUUID } from 'crypto'
import { createAbortErrorReason } from '../utils/abortController.js'
import { logForDebugging } from '../utils/debug.js'
import {
  notifyCommandLifecycle,
  type CommandLifecycleState,
} from '../utils/commandLifecycle.js'
import {
  clientInterruptLabel,
  createInterruptAbortReason,
  type InterruptHookSource,
  remoteCancelAbortReason,
  remoteRewindAbortReason,
  systemPermissionDeniedAbortReason,
  userPermissionDeniedAbortReason,
} from '../utils/hooks/interruptReason.js'
import { SettingsSchema } from '../utils/settings/types.js'
import { Stream } from '../utils/stream.js'
import {
  applyHostStickyToPrepared,
  type HostStickyControlState,
} from './hostPermissionLayers.js'

/** densable turn intent payload (type stripped at streamInput). */
export type HostTurnIntent = {
  uuid?: string
  message?: unknown
  parent_tool_use_id?: string | null
  priority?: string
  shouldQuery?: boolean
  timestamp?: string
  origin?: unknown
  [key: string]: unknown
}

export type HostEngineIntent =
  | ({ type: 'turn' } & HostTurnIntent)
  | { type: 'interrupt'; reason?: string; source?: InterruptHookSource }
  | { type: 'set_model'; model?: string | null }
  | { type: 'set_permission_mode'; mode: string }
  | {
      type: 'set_max_thinking_tokens'
      max_thinking_tokens: number | null | undefined
    }
  | { type: 'apply_flag_settings'; settings: Record<string, unknown> }
  | { type: 'seed_read_state'; path: string; seed: unknown }

export type HostEngineLifecycleFrame = {
  type: 'command_lifecycle'
  /** densable Ae field name (Host yield shape). */
  command_uuid: string
  state: CommandLifecycleState
  session_id?: string
}

/**
 * densable run generator return value carries terminal `reason` (qr).
 * See Me: `qr=Wr.value?Wr.value.reason:void 0`.
 */
export type HostTurnReturn = {
  reason?: string
  [key: string]: unknown
}

export type HostEngineLog = (
  message: string,
  meta?: { level?: 'warn' | 'error' | 'info' | 'verbose' },
) => void

export type CreateHostEngineOptions<TPrepared = HostTurnIntent> = {
  /**
   * Optional dynamic session ID resolver so `/clear` / session rotation
   * updates subsequent lifecycle and synthesized result frames.
   */
  getSessionId?: () => string | undefined
  /**
   * densable D / hostOwnsPermissionMode — when true, sticky permission_mode
   * is latched but not applied as a permissionLayers entry (host owns mode).
   */
  hostOwnsPermissionMode?: boolean
  /**
   * densable onCommandLifecycle / x — also mirrors to notifyCommandLifecycle
   * for stream-json Host/CCR unless `mirrorCommandLifecycleToSdk === false`.
   */
  onCommandLifecycle?: (uuid: string, state: CommandLifecycleState) => void
  /**
   * When false, skip the automatic `notifyCommandLifecycle` call inside
   * `emitLifecycle` (for hosts like headless `print` that route through
   * `onCommandLifecycle` to align terminal delivery with `result` /
   * `heldBackResult`). Defaults to `true`.
   */
  mirrorCommandLifecycleToSdk?: boolean
  /**
   * Optional observer invoked when sticky control intents (`set_model`,
   * `set_permission_mode`, `set_max_thinking_tokens`, `apply_flag_settings`,
   * `seed_read_state`) are dispatched through `Ke()`.
   */
  onControlIntent?: (intent: HostEngineIntent) => void
  /**
   * Optional predicate checked before starting a queued turn in `Me()` (and
   * when reporting `pendingTurnCount()` / `interrupt().still_queued`). Turns
   * returning `true` emit `'cancelled'` without invoking `prepareTurn` or
   * `runTurn`. Must be side-effect free.
   */
  shouldSkipTurn?: (intent: HostTurnIntent) => boolean
  /** Called once when `Me()` or `Ne()` consumes a turn skipped by `shouldSkipTurn`. */
  onTurnSkipped?: (intent: HostTurnIntent) => void
  /** Called in `Ne()` teardown for each remaining queued turn discarded from `L`. */
  onDiscardTurn?: (intent: HostTurnIntent) => void
  /**
   * densable queryParams builder t(Ze). On throw → lifecycle cancelled,
   * turn not run (densable turn_setup_failed path simplified to cancel).
   */
  prepareTurn?: (intent: HostTurnIntent) => Promise<TPrepared> | TPrepared
  /**
   * densable run e(...). Yielded values are re-yielded from the engine
   * generator. Must respect abortController.signal.
   * Generator return value may include `{ reason }` (densable qr).
   */
  runTurn: (
    prepared: TPrepared,
    abortController: AbortController,
    intent: HostTurnIntent,
  ) => AsyncGenerator<unknown, HostTurnReturn | undefined | unknown, unknown>
  log?: HostEngineLog
}

export type HostEngineControls = {
  /** densable streamInput — each item becomes a turn; finally closes. */
  streamInput: (source: AsyncIterable<Record<string, unknown>>) => Promise<void>
  /** densable close / Ye */
  close: () => void
  /** densable interrupt — abort in-flight; return still_queued uuids */
  interrupt: (
    reason?: string,
    source?: InterruptHookSource,
  ) => Promise<{ still_queued: string[] }>
  setModel: (model: string | null | undefined) => Promise<void>
  setPermissionMode: (mode: string) => Promise<void>
  setMaxThinkingTokens: (max: number | null | undefined) => Promise<void>
  applyFlagSettings: (settings: Record<string, unknown>) => Promise<void>
  seedReadState: (path: string, seed: unknown) => Promise<void>
  /** densable turnCount */
  turnCount: () => number
  /** Test/host: is closed-gate latched */
  isClosed: () => boolean
  /** Test: pending mirror queue length */
  pendingTurnCount: () => number
  /** densable Ke — advanced / control-plane inject */
  dispatch: (intent: HostEngineIntent) => void
}

export type HostEngine = AsyncGenerator<unknown, void, unknown> &
  HostEngineControls

const DROPPED_TURN_LOG = '[engine] dropped turn intent received after close()'

// ── densable terminal-reason taxonomy (qdt / fRs / WEo / Y6o) ──────────────

/**
 * densable qdt — user-abort terminal reasons.
 * `function qdt(e){return e==="aborted_streaming"||e==="aborted_tools"}`
 */
export function isUserAbortTerminalReason(reason: string | undefined): boolean {
  return reason === 'aborted_streaming' || reason === 'aborted_tools'
}

/**
 * densable fRs — error-class terminal reasons (true → cancelled via WEo).
 * Non-error terminals (max_turns, completed, stop_hook_prevented, …) return false.
 */
export function isErrorClassTerminalReason(
  reason: string | undefined,
): boolean {
  if (reason === undefined) return false
  switch (reason) {
    case 'blocking_limit':
    case 'rapid_refill_breaker':
    case 'prompt_too_long':
    case 'image_error':
    case 'model_error':
    case 'api_error':
    case 'malformed_tool_use_exhausted':
    case 'budget_exhausted':
    case 'structured_output_retry_exhausted':
    case 'tool_deferred_unavailable':
    case 'turn_setup_failed':
      return true
    case 'aborted_streaming':
    case 'aborted_tools':
    case 'stop_hook_prevented':
    case 'hook_stopped':
    case 'tool_deferred':
    case 'max_turns':
    case 'background_requested':
    case 'completed':
      return false
    default:
      return false
  }
}

/**
 * densable WEo — `function WEo(e){return qdt(e)||fRs(e)}`
 */
export function isCancelledTerminalReason(reason: string | undefined): boolean {
  return isUserAbortTerminalReason(reason) || isErrorClassTerminalReason(reason)
}

/**
 * densable Y6o — turn-end lifecycle state.
 * `function Y6o(e,t){return t||WEo(e)?"cancelled":"completed"}`
 * @param terminalReason densable qr (run generator return .reason)
 * @param aborted densable Ur (yt.signal.aborted)
 */
export function resolveTurnLifecycleState(
  terminalReason: string | undefined,
  aborted: boolean,
): 'completed' | 'cancelled' {
  return aborted || isCancelledTerminalReason(terminalReason)
    ? 'cancelled'
    : 'completed'
}

function extractTerminalReason(value: unknown): string | undefined {
  if (value !== null && typeof value === 'object' && 'reason' in value) {
    const r = (value as { reason?: unknown }).reason
    return typeof r === 'string' ? r : undefined
  }
  return undefined
}

function extractAssistantResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i]
    if (
      block !== null &&
      typeof block === 'object' &&
      'type' in block &&
      (block as { type?: unknown }).type === 'text' &&
      'text' in block &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      return (block as { text: string }).text
    }
  }
  return ''
}

type SynthesizedResultFrame = {
  type: 'result'
  subtype:
    | 'success'
    | 'error_during_execution'
    | 'error_max_turns'
    | 'error_max_budget_usd'
  is_error: boolean
  duration_ms: number
  uuid: string
  session_id?: string
  terminal_reason?: string
  stop_reason?: string | null
  result?: string
  errors?: string[]
  num_turns?: number
  deferred_tool_use?: { id: string; name: string; input: unknown }
}

function defaultLog(
  message: string,
  meta?: { level?: 'warn' | 'error' | 'info' | 'verbose' },
): void {
  logForDebugging(message, {
    level: meta?.level === 'verbose' ? 'debug' : (meta?.level ?? 'info'),
  })
}

/**
 * densable S8o factory — closed-gate host engine.
 */
export function createHostEngine<TPrepared = HostTurnIntent>(
  options: CreateHostEngineOptions<TPrepared>,
): HostEngine {
  const log = options.log ?? defaultLog
  const mirrorCommandLifecycleToSdk =
    options.mirrorCommandLifecycleToSdk !== false
  const resolveSessionId = (): string | undefined => options.getSessionId?.()

  // densable: H = new YZ (async queue), L = [], N = null, q = null, ae = false, P = 0
  const H = new Stream<HostTurnIntent>()
  const L: HostTurnIntent[] = []
  let N: string | null = null
  let q: AbortController | null = null
  const prepareInterrupt = {
    preparing: false,
    requested: false,
    reason: undefined as string | undefined,
    source: undefined as InterruptHookSource | undefined,
  }
  let ae = false
  let tearingDown = false
  let P = 0

  // densable sticky control fields (U/W/$/G + se) — applied in Me as
  // permissionLayers + readFileState seed merge (hostPermissionLayers.ts).
  let pendingModel: string | null = null
  let pendingPermissionMode: string | null = null
  let pendingMaxThinking: number | null | undefined
  let pendingFlagSettings: Record<string, unknown> | null = null
  const seedReadStateMap = new Map<string, unknown>()
  const hostOwnsPermissionMode = options.hostOwnsPermissionMode === true

  function stickySnapshot(): HostStickyControlState {
    return {
      model: pendingModel,
      permissionMode: pendingPermissionMode,
      maxThinkingTokens: pendingMaxThinking,
      flagSettings: pendingFlagSettings,
    }
  }

  // densable he — lifecycle frames to yield between turns
  const lifecycleOutbox: HostEngineLifecycleFrame[] = []

  function emitLifecycle(uuid: string, state: CommandLifecycleState): void {
    try {
      options.onCommandLifecycle?.(uuid, state)
    } catch {
      /* densable Ie swallows callback errors via ke */
    }
    if (mirrorCommandLifecycleToSdk) {
      // stream-json / CCR path uses `uuid` field (notifyCommandLifecycle)
      notifyCommandLifecycle(uuid, state)
    }
    const sid = resolveSessionId()
    // densable Ae yield shape uses command_uuid
    lifecycleOutbox.push({
      type: 'command_lifecycle',
      command_uuid: uuid,
      state,
      ...(sid ? { session_id: sid } : {}),
    })
  }

  function* drainLifecycleOutbox(): Generator<HostEngineLifecycleFrame> {
    while (lifecycleOutbox.length > 0) {
      const frame = lifecycleOutbox.shift()!
      log(`[engine] yield command_lifecycle/${frame.state}`, {
        level: 'verbose',
      })
      yield frame
    }
  }

  /** densable Ye */
  function Ye(): void {
    ae = true
    H.done()
  }

  function resolveHostInterruptAbortReason(
    reason?: string,
    source?: InterruptHookSource,
  ): DOMException | Error | undefined {
    if (reason === undefined) return undefined
    if (reason === 'shutdown') {
      return createAbortErrorReason('shutdown')
    }
    if (reason === 'remote-cancel') {
      return remoteCancelAbortReason(source ?? 'user')
    }
    if (reason === 'remote-rewind') {
      return remoteRewindAbortReason()
    }
    if (reason === 'send-now') {
      return createInterruptAbortReason(
        'remote-cancel',
        clientInterruptLabel({ source: source ?? 'user', isSendNow: true }),
      )
    }
    if (reason === 'permission-denied') {
      return systemPermissionDeniedAbortReason()
    }
    if (reason === 'permission-denied-client') {
      return systemPermissionDeniedAbortReason('client')
    }
    if (reason === 'user-permission-denied-terminal') {
      return userPermissionDeniedAbortReason('terminal')
    }
    if (reason === 'user-permission-denied-client') {
      return userPermissionDeniedAbortReason('client')
    }
    return createAbortErrorReason(reason)
  }

  function abortActiveTurn(
    reason?: string,
    source?: InterruptHookSource,
  ): void {
    if (q && !q.signal.aborted) {
      const abortReason = resolveHostInterruptAbortReason(reason, source)
      if (abortReason !== undefined) {
        q.abort(abortReason)
      } else {
        q.abort()
      }
    } else if (prepareInterrupt.preparing) {
      prepareInterrupt.requested = true
      prepareInterrupt.reason = reason
      prepareInterrupt.source = source
    }
  }

  /** densable Ke */
  function Ke(intent: HostEngineIntent): void {
    switch (intent.type) {
      case 'turn': {
        if (ae) {
          log(DROPPED_TURN_LOG, { level: 'warn' })
          break
        }
        const { type: _t, ...rest } = intent
        const turn = rest as HostTurnIntent
        L.push(turn)
        if (turn.uuid !== undefined) {
          emitLifecycle(turn.uuid, 'queued')
        }
        H.enqueue(turn)
        break
      }
      case 'interrupt': {
        abortActiveTurn(intent.reason, intent.source)
        break
      }
      case 'set_model': {
        pendingModel = intent.model ?? null
        if (pendingFlagSettings && 'model' in pendingFlagSettings) {
          const { model: _droppedModel, ...restFlagSettings } =
            pendingFlagSettings
          pendingFlagSettings =
            Object.keys(restFlagSettings).length > 0 ? restFlagSettings : null
        }
        log(`[engine] send set_model model=${intent.model}`)
        options.onControlIntent?.(intent)
        break
      }
      case 'set_permission_mode': {
        pendingPermissionMode = intent.mode
        options.onControlIntent?.(intent)
        break
      }
      case 'set_max_thinking_tokens': {
        pendingMaxThinking = intent.max_thinking_tokens
        log(
          `[engine] send set_max_thinking_tokens max=${intent.max_thinking_tokens}`,
        )
        options.onControlIntent?.(intent)
        break
      }
      case 'apply_flag_settings': {
        if (
          typeof intent.settings !== 'object' ||
          intent.settings === null ||
          Array.isArray(intent.settings)
        ) {
          break
        }
        const merged: Record<string, unknown> = {
          ...(pendingFlagSettings ?? {}),
          ...intent.settings,
        }
        for (const key of Object.keys(merged)) {
          if (merged[key] === null) {
            delete merged[key]
          }
        }
        if (!SettingsSchema().safeParse(merged).success) {
          log(
            `[engine] rejected invalid apply_flag_settings keys=${Object.keys(intent.settings).join(',')}`,
            { level: 'warn' },
          )
          break
        }
        pendingFlagSettings = Object.keys(merged).length > 0 ? merged : null
        if (Object.hasOwn(intent.settings, 'model')) {
          pendingModel = null
        }
        log(
          `[engine] send apply_flag_settings keys=${Object.keys(intent.settings).join(',')}`,
        )
        options.onControlIntent?.(intent)
        break
      }
      case 'seed_read_state': {
        seedReadStateMap.set(intent.path, intent.seed)
        log(`[engine] send seed_read_state path=${intent.path}`)
        options.onControlIntent?.(intent)
        break
      }
      default:
        break
    }
  }

  async function* Me(): AsyncGenerator<unknown, void, unknown> {
    // densable for await (Ze of H)
    for await (const Ze of H) {
      if (tearingDown) {
        return
      }
      yield* drainLifecycleOutbox()
      if (options.shouldSkipTurn?.(Ze)) {
        L.shift()
        if (Ze.uuid !== undefined) {
          emitLifecycle(Ze.uuid, 'cancelled')
        }
        options.onTurnSkipped?.(Ze)
        yield* drainLifecycleOutbox()
        continue
      }
      const turnStartedAt = performance.now()

      let prepared: TPrepared
      prepareInterrupt.preparing = true
      prepareInterrupt.requested = false
      prepareInterrupt.reason = undefined
      prepareInterrupt.source = undefined
      try {
        if (options.prepareTurn) {
          prepared = await options.prepareTurn(Ze)
        } else {
          prepared = Ze as unknown as TPrepared
        }
      } catch (err) {
        prepareInterrupt.requested = false
        prepareInterrupt.reason = undefined
        prepareInterrupt.source = undefined
        // Official 2.1.328 HGt (chunk@306199530.js @72400-73000):
        // emit cancelled lifecycle and yield an error_during_execution result
        // with terminal_reason 'turn_setup_failed' BEFORE continuing so
        // runHostEngineTurn never deadlocks feed.readLock.
        L.shift()
        if (Ze.uuid !== undefined) {
          emitLifecycle(Ze.uuid, 'cancelled')
        }
        const errMsg = err instanceof Error ? err.message : String(err)
        log(`[engine] turn setup failed: ${errMsg}`, { level: 'error' })
        yield* drainLifecycleOutbox()
        const sid = resolveSessionId()
        const setupErrorResult: SynthesizedResultFrame = {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          terminal_reason: 'turn_setup_failed',
          errors: [`queryParams builder failed: ${errMsg}`],
          duration_ms: Math.max(
            0,
            Math.round(performance.now() - turnStartedAt),
          ),
          uuid: randomUUID(),
          ...(sid ? { session_id: sid } : {}),
        }
        yield setupErrorResult
        continue
      } finally {
        prepareInterrupt.preparing = false
      }
      if (tearingDown) {
        return
      }

      P++
      const yt = new AbortController()
      q = yt
      if (prepareInterrupt.requested) {
        const interruptReason = prepareInterrupt.reason
        const interruptSource = prepareInterrupt.source
        prepareInterrupt.requested = false
        prepareInterrupt.reason = undefined
        prepareInterrupt.source = undefined
        const abortReason = resolveHostInterruptAbortReason(
          interruptReason,
          interruptSource,
        )
        if (abortReason !== undefined) {
          yt.abort(abortReason)
        } else {
          yt.abort()
        }
      }
      L.shift()
      if (Ze.uuid !== undefined) {
        emitLifecycle(Ze.uuid, 'started')
        N = Ze.uuid
      } else {
        N = null
      }
      yield* drainLifecycleOutbox()
      log(`[engine] turn ${P} start`)

      // densable Me: merge se seeds + sticky U/W/$/G → permissionLayers
      const preparedWithSticky = applyHostStickyToPrepared(
        prepared,
        stickySnapshot(),
        seedReadStateMap,
        hostOwnsPermissionMode,
      )
      // densable clears se after apply (one-shot seed per path batch)
      seedReadStateMap.clear()

      // densable: Er=null, Ur, qr from run generator
      let Er: string | null = null
      let qr: string | undefined
      let Ur = false
      let sawResult = false
      let deferredResultFrame: unknown
      let lastAssistantIsApiError = false
      let lastStopReason: string | null = null
      let lastResultText = ''
      let maxTurnsAttachment:
        | { turnCount: number; maxTurns: number }
        | undefined
      let deferredToolUse:
        | { id: string; name: string; input: unknown }
        | undefined
      const wr = options.runTurn(preparedWithSticky, yt, Ze)
      try {
        try {
          let step = await wr.next()
          while (!step.done) {
            if (tearingDown) {
              break
            }
            yield* drainLifecycleOutbox()
            const frame = step.value
            if (frame !== null && typeof frame === 'object') {
              const rec = frame as Record<string, unknown>
              const frameType = rec.type
              if (frameType === 'result') {
                // Keep only the latest terminal result frame and defer yielding
                // until after `finally` (`q = null` + `drainLifecycleOutbox()`).
                sawResult = true
                deferredResultFrame = frame
                step = await wr.next()
                continue
              } else if (
                frameType === 'user' &&
                !('parent_tool_use_id' in rec && rec.parent_tool_use_id)
              ) {
                lastAssistantIsApiError = false
                lastResultText = ''
              } else if (
                frameType === 'assistant' &&
                !('parent_tool_use_id' in rec && rec.parent_tool_use_id)
              ) {
                const msgObj =
                  rec.message !== null && typeof rec.message === 'object'
                    ? (rec.message as {
                        stop_reason?: unknown
                        content?: unknown
                      })
                    : undefined
                if (typeof msgObj?.stop_reason === 'string') {
                  lastStopReason = msgObj.stop_reason
                }
                lastAssistantIsApiError = rec.isApiErrorMessage === true
                lastResultText = extractAssistantResultText(msgObj?.content)
              } else if (frameType === 'stream_event') {
                const ev =
                  rec.event !== null && typeof rec.event === 'object'
                    ? (rec.event as {
                        type?: unknown
                        delta?: { stop_reason?: unknown }
                      })
                    : undefined
                if (
                  ev?.type === 'message_delta' &&
                  typeof ev.delta?.stop_reason === 'string'
                ) {
                  lastStopReason = ev.delta.stop_reason
                }
              } else if (frameType === 'attachment') {
                const att =
                  rec.attachment !== null && typeof rec.attachment === 'object'
                    ? (rec.attachment as Record<string, unknown>)
                    : undefined
                if (
                  att?.type === 'max_turns_reached' &&
                  typeof att.turnCount === 'number' &&
                  typeof att.maxTurns === 'number'
                ) {
                  maxTurnsAttachment = {
                    turnCount: att.turnCount,
                    maxTurns: att.maxTurns,
                  }
                } else if (
                  att?.type === 'hook_deferred_tool' &&
                  typeof att.toolUseID === 'string' &&
                  typeof att.toolName === 'string'
                ) {
                  deferredToolUse = {
                    id: att.toolUseID,
                    name: att.toolName,
                    input: att.toolInput,
                  }
                }
              }
            }
            yield frame
            step = await wr.next()
          }
          // densable: qr=Wr.value?Wr.value.reason:void 0
          qr = extractTerminalReason(step.value)
        } catch (err) {
          // densable: catch(Wr){Er=le(Wr)}
          Er = err instanceof Error ? err.message : String(err)
        } finally {
          // densable: Ur=yt.signal.aborted; await wr.return(void 0).catch(()=>{})
          Ur = yt.signal.aborted
          await wr.return(undefined).catch(() => {})
        }

        // densable: ln=Ae(Ze.uuid, Er!==null?"cancelled":Y6o(qr,Ur)); N=null
        if (N !== null) {
          const state: CommandLifecycleState =
            Er !== null ? 'cancelled' : resolveTurnLifecycleState(qr, Ur)
          emitLifecycle(N, state)
          N = null
        }
        if (Er !== null) {
          log(`[engine] turn ${P} error: ${Er}`, { level: 'error' })
        }
      } finally {
        q = null
        log(`[engine] turn ${P} end`)
        if (tearingDown) {
          lifecycleOutbox.length = 0
        } else {
          yield* drainLifecycleOutbox()
        }
      }
      if (tearingDown) {
        return
      }

      // Official 2.1.328 HGt (chunk@306199530.js @83300-84900):
      // Emit the terminal result envelope (either runTurn's explicit result or
      // a synthesized envelope) AFTER runTurn exits and its finally cleanup +
      // terminal command_lifecycle complete (so hostEngine is idle while
      // waiting for the next turn). Non-error terminals (stop_hook_prevented,
      // hook_stopped, background_requested, tool_deferred, user aborts) stay
      // is_error: false. If runTurn threw after yielding a result (`Er !== null`),
      // prefer the error envelope over the stale pre-throw frame.
      if (sawResult && Er === null) {
        yield deferredResultFrame
      } else {
        const duration_ms = Math.max(
          0,
          Math.round(performance.now() - turnStartedAt),
        )
        const sid = resolveSessionId()
        const base = {
          type: 'result' as const,
          duration_ms,
          uuid: randomUUID(),
          ...(sid ? { session_id: sid } : {}),
          ...(qr !== undefined ? { terminal_reason: qr } : {}),
        }
        let resultEnvelope: SynthesizedResultFrame
        if (qr === 'budget_exhausted') {
          resultEnvelope = {
            ...base,
            subtype: 'error_max_budget_usd',
            is_error: true,
            errors: ['Exceeded budget'],
          }
        } else if (
          Er === null &&
          deferredToolUse === undefined &&
          maxTurnsAttachment !== undefined
        ) {
          resultEnvelope = {
            ...base,
            subtype: 'error_max_turns',
            is_error: true,
            num_turns: maxTurnsAttachment.turnCount,
            errors: [
              `Reached maximum number of turns (${maxTurnsAttachment.maxTurns})`,
            ],
          }
        } else if (Er !== null) {
          resultEnvelope = {
            ...base,
            subtype: 'error_during_execution',
            is_error: true,
            errors: [Er],
          }
        } else {
          resultEnvelope = {
            ...base,
            subtype: 'success',
            is_error: lastAssistantIsApiError || isErrorClassTerminalReason(qr),
            stop_reason:
              deferredToolUse !== undefined ? 'tool_deferred' : lastStopReason,
            result: lastResultText,
            ...(deferredToolUse !== undefined
              ? { deferred_tool_use: deferredToolUse }
              : {}),
          }
        }
        yield resultEnvelope
      }
    }
    yield* drainLifecycleOutbox()
  }

  function finalizeTeardown(): void {
    prepareInterrupt.preparing = false
    prepareInterrupt.requested = false
    prepareInterrupt.reason = undefined
    prepareInterrupt.source = undefined
    // densable: cancel in-flight; discard remaining L
    if (N !== null) {
      emitLifecycle(N, 'cancelled')
      N = null
    }
    for (const Ve of L) {
      if (options.shouldSkipTurn?.(Ve)) {
        if (Ve.uuid !== undefined) {
          emitLifecycle(Ve.uuid, 'cancelled')
        }
        options.onTurnSkipped?.(Ve)
      } else if (Ve.uuid !== undefined) {
        emitLifecycle(Ve.uuid, 'discarded')
      }
      options.onDiscardTurn?.(Ve)
    }
    L.length = 0
  }

  /** densable Ne */
  async function* Ne(): AsyncGenerator<unknown, void, unknown> {
    try {
      yield* Me()
    } finally {
      finalizeTeardown()
      if (tearingDown) {
        lifecycleOutbox.length = 0
      } else {
        yield* drainLifecycleOutbox()
      }
    }
  }

  const pt = Ne()
  const st = pt.return.bind(pt)
  const De = pt.throw.bind(pt)

  const controls: HostEngineControls = {
    streamInput: async source => {
      try {
        for await (const Ze of source) {
          const { type: _Tt, ...Et } = Ze
          Ke({ type: 'turn', ...Et })
        }
      } finally {
        Ye()
      }
    },
    close: Ye,
    interrupt: async (reason, source) => {
      Ke({ type: 'interrupt', reason, source })
      const queuedTurns = prepareInterrupt.preparing ? L.slice(1) : L
      return {
        still_queued: queuedTurns.flatMap(Ze =>
          Ze.uuid !== undefined && !options.shouldSkipTurn?.(Ze)
            ? [Ze.uuid]
            : [],
        ),
      }
    },
    setModel: async model => {
      Ke({ type: 'set_model', model })
    },
    setPermissionMode: async mode => {
      Ke({ type: 'set_permission_mode', mode })
    },
    setMaxThinkingTokens: async max => {
      Ke({ type: 'set_max_thinking_tokens', max_thinking_tokens: max })
    },
    applyFlagSettings: async settings => {
      Ke({ type: 'apply_flag_settings', settings })
    },
    seedReadState: async (path, seed) => {
      Ke({ type: 'seed_read_state', path, seed })
    },
    turnCount: () => P,
    isClosed: () => ae,
    pendingTurnCount: () =>
      options.shouldSkipTurn
        ? L.filter(Ze => !options.shouldSkipTurn!(Ze)).length
        : L.length,
    dispatch: Ke,
  }

  // densable: pt.return/throw first Ye then original; abort active turn and
  // suppress finally yields so return()/throw() never hang on in-flight I/O
  // or suspend before Ne()'s finally cleanup completes.
  const engine = Object.assign(pt, controls, {
    return: async (value?: undefined) => {
      tearingDown = true
      Ye()
      abortActiveTurn('engine-return')
      try {
        return await st(value)
      } finally {
        finalizeTeardown()
        lifecycleOutbox.length = 0
      }
    },
    throw: async (err?: unknown) => {
      tearingDown = true
      Ye()
      abortActiveTurn('engine-throw')
      try {
        return await De(err)
      } finally {
        finalizeTeardown()
        lifecycleOutbox.length = 0
      }
    },
  }) as HostEngine

  return engine
}

/** densable drop log string — exported for tests. */
export const HOST_ENGINE_DROPPED_TURN_LOG = DROPPED_TURN_LOG

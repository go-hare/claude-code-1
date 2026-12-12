/**
 * Unified HostEngine adapter for QueryEngine / headless print.
 *
 * Wires QueryEngine's turn lifecycle, closed-gate (`Ye`), serialized intent
 * queue (`Ke`/`Me`/`Ne`), interrupt (`still_queued` + `command_lifecycle`),
 * and sticky control intents (`setModel`, `setPermissionMode`,
 * `setMaxThinkingTokens`, `applyFlagSettings`, `seedReadState`) directly
 * through `createHostEngine` and `hostPermissionLayers`.
 */

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { randomUUID } from 'crypto'
import { getAbortReasonMessage } from '../utils/abortController.js'
import type { CommandLifecycleState } from '../utils/commandLifecycle.js'
import type { FileStateCache } from '../utils/fileStateCache.js'
import type { ThinkingConfig } from '../utils/thinking.js'
import {
  createHostEngine,
  type HostEngine,
  type HostEngineIntent,
  type HostEngineLog,
  type HostTurnIntent,
  type HostTurnReturn,
} from './hostEngine.js'
import type { HostPermissionLayer } from './hostPermissionLayers.js'
import { thinkingConfigFromMaxTokens } from './permissionLayerReaders.js'

const TURN_TOKEN_FIELD = '_qeTurnToken'
const RAW_TURN_MARKER = Symbol('raw-host-turn')

type QueryEngineHostTurnAlsScope = {
  runInScope: <T>(fn: () => T) => T
  bindGenerator: <T, TReturn = void, TNext = unknown>(
    createGen: () => AsyncGenerator<T, TReturn, TNext>,
  ) => AsyncGenerator<T, TReturn, TNext>
}

type QueryEngineHostTurnInput<TOptions extends { uuid?: string }> = {
  prompt: string | ContentBlockParam[]
  options?: TOptions
  alsScope?: QueryEngineHostTurnAlsScope
}

type QueryEngineHostStickyResolved = {
  model?: string
  thinkingConfig?: ThinkingConfig
  flagSettings?: Record<string, unknown>
}

export type QueryEngineHostTurnRuntime = {
  abortController: AbortController
  permissionLayers?: HostPermissionLayer[]
  sticky: QueryEngineHostStickyResolved
}

type QueryEngineHostPreparedTurn<TOptions extends { uuid?: string }> = {
  prompt: string | ContentBlockParam[]
  options?: TOptions
  alsScope?: QueryEngineHostTurnAlsScope
  /**
   * Carrier object consumed by `HostEngine`'s `applyHostStickyToPrepared`:
   * merges sticky `permissionLayers`, projects `mainLoopModel`/`thinkingConfig`,
   * and applies one-shot `seedReadState` entries into `readFileState`.
   */
  toolUseContext: {
    options: {
      mainLoopModel?: string
      thinkingConfig?: ThinkingConfig
    }
    permissionLayers?: HostPermissionLayer[]
    readFileState: FileStateCache
  }
}

/**
 * Extract effective sticky control intents from `HostPermissionLayer[]`
 * using last-wins semantics matching `permissionLayerReaders.ts`.
 */
function extractStickyControlFromLayers(
  layers: readonly HostPermissionLayer[] | undefined,
): QueryEngineHostStickyResolved {
  if (!layers || layers.length === 0) return {}
  let model: string | undefined
  let thinkingConfig: ThinkingConfig | undefined
  let flagSettings: Record<string, unknown> | undefined

  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue
    switch (layer.kind) {
      case 'model':
        if (typeof layer.mainLoopModel === 'string') {
          model = layer.mainLoopModel
        }
        break
      case 'max_thinking_tokens':
        thinkingConfig = thinkingConfigFromMaxTokens(layer.maxThinkingTokens)
        break
      case 'flag_settings':
        if (
          layer.settings !== null &&
          typeof layer.settings === 'object' &&
          !Array.isArray(layer.settings)
        ) {
          flagSettings = {
            ...(flagSettings ?? {}),
            ...layer.settings,
          }
        }
        break
      default:
        break
    }
  }

  return {
    ...(model !== undefined ? { model } : {}),
    ...(thinkingConfig !== undefined ? { thinkingConfig } : {}),
    ...(flagSettings !== undefined ? { flagSettings } : {}),
  }
}

/**
 * Derive a QueryEngine prompt payload from a raw `HostTurnIntent` when a
 * caller drives `queryEngine.hostEngine` directly via `dispatch` or
 * `streamInput`.
 */
function extractPromptFromHostTurnIntent(
  intent: HostTurnIntent,
): string | ContentBlockParam[] {
  const msg = intent.message
  if (typeof msg === 'string') return msg
  if (Array.isArray(msg)) return msg as ContentBlockParam[]
  if (msg && typeof msg === 'object' && 'content' in msg) {
    const content = (msg as { content?: unknown }).content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return content as ContentBlockParam[]
  }
  return ''
}

function isResultFrame(frame: unknown): boolean {
  return (
    frame !== null &&
    typeof frame === 'object' &&
    (frame as { type?: unknown }).type === 'result'
  )
}

function isCommandLifecycleFrame(frame: unknown): boolean {
  return (
    frame !== null &&
    typeof frame === 'object' &&
    (frame as { type?: unknown }).type === 'command_lifecycle'
  )
}

type TurnChannelItem<T> =
  | { kind: 'frame'; value: T }
  | { kind: 'error'; error: unknown }
  | { kind: 'done' }

type TurnFrameChannel<T> = {
  push: (value: T) => void
  fail: (error: unknown) => void
  close: () => void
  take: () => Promise<TurnChannelItem<T>>
}

function createTurnFrameChannel<T>(): TurnFrameChannel<T> {
  const items: TurnChannelItem<T>[] = []
  const waiters: Array<(item: TurnChannelItem<T>) => void> = []
  let closed = false

  const deliver = (item: TurnChannelItem<T>): void => {
    const waiter = waiters.shift()
    if (waiter) {
      waiter(item)
    } else {
      items.push(item)
    }
  }

  return {
    push(value: T) {
      if (closed) return
      deliver({ kind: 'frame', value })
    },
    fail(error: unknown) {
      if (closed) return
      closed = true
      deliver({ kind: 'error', error })
      while (waiters.length > 0) {
        waiters.shift()!({ kind: 'done' })
      }
    },
    close() {
      if (closed) return
      closed = true
      if (waiters.length > 0) {
        while (waiters.length > 0) {
          waiters.shift()!({ kind: 'done' })
        }
      } else {
        items.push({ kind: 'done' })
      }
    },
    take() {
      if (items.length > 0) {
        return Promise.resolve(items.shift()!)
      }
      if (closed) {
        return Promise.resolve({ kind: 'done' })
      }
      return new Promise<TurnChannelItem<T>>(resolve => {
        waiters.push(resolve)
      })
    },
  }
}

type DeferredVoid = {
  promise: Promise<void>
  resolve: () => void
}

function createDeferredVoid(): DeferredVoid {
  let resolve = () => {}
  const promise = new Promise<void>(r => {
    resolve = r
  })
  return { promise, resolve }
}

type SubmittedTurnState =
  | 'queued'
  | 'pumping'
  | 'consumed_directly'
  | 'cancelled_before_start'
  | 'finished'

type SubmittedTurnEntry<TOptions extends { uuid?: string }, TFrame> = {
  token: string
  input: QueryEngineHostTurnInput<TOptions>
  scope: QueryEngineHostTurnAlsScope
  channel: TurnFrameChannel<TFrame>
  finished: DeferredVoid
  state: SubmittedTurnState
  consumerStarted: boolean
  consumerClosed: boolean
  interruptRequested: boolean
  hasFatalError: boolean
  fatalError: unknown
}

export type CreateQueryEngineHostControlPlaneDeps<
  TOptions extends { uuid?: string; shouldQuery?: boolean; origin?: unknown },
  TFrame,
> = {
  getSessionId: () => string
  getReadFileState: () => FileStateCache
  /**
   * Resolve the external AbortController to bridge with `HostEngine`'s
   * per-turn `AbortController` for a newly starting turn.
   */
  resolveExternalAbortController: () => AbortController | undefined
  /** Default engine-bound ALS scope when driven directly via `hostEngine`. */
  defaultAlsScope: QueryEngineHostTurnAlsScope
  hostOwnsPermissionMode?: boolean
  onCommandLifecycle?: (uuid: string, state: CommandLifecycleState) => void
  mirrorCommandLifecycleToSdk?: boolean
  onControlIntent?: (intent: HostEngineIntent) => void
  log?: HostEngineLog
  executeTurn: (
    prompt: string | ContentBlockParam[],
    options: TOptions | undefined,
    runtime: QueryEngineHostTurnRuntime,
  ) => AsyncGenerator<TFrame, HostTurnReturn | undefined, unknown>
}

export type QueryEngineHostControlPlane<
  TOptions extends { uuid?: string; shouldQuery?: boolean; origin?: unknown },
  TFrame,
> = {
  readonly hostEngine: HostEngine
  submitTurn: (
    input: QueryEngineHostTurnInput<TOptions>,
  ) => AsyncGenerator<TFrame, void, unknown>
  hasActiveTurn: () => boolean
}

type InternalPreparedTurn<
  TOptions extends { uuid?: string },
  TFrame,
> = QueryEngineHostPreparedTurn<TOptions> & {
  entry?: SubmittedTurnEntry<TOptions, TFrame>
}

/**
 * Construct the unified `HostEngine`-backed control plane for a `QueryEngine`.
 */
export function createQueryEngineHostControlPlane<
  TOptions extends { uuid?: string; shouldQuery?: boolean; origin?: unknown },
  TFrame,
>(
  deps: CreateQueryEngineHostControlPlaneDeps<TOptions, TFrame>,
): QueryEngineHostControlPlane<TOptions, TFrame> {
  const pendingByToken = new Map<string, SubmittedTurnEntry<TOptions, TFrame>>()
  const cancelledTokens = new Set<string>()
  const submittedOrder: Array<SubmittedTurnEntry<TOptions, TFrame>> = []
  let activeEntry: SubmittedTurnEntry<TOptions, TFrame> | null = null
  let activeTurnAbortController: AbortController | null = null
  let currentEngineTurnToken: string | typeof RAW_TURN_MARKER | null = null
  let pumpRunning = false
  let generatorLockTail: Promise<void> = Promise.resolve()

  async function withGeneratorLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = generatorLockTail
    let release = () => {}
    generatorLockTail = new Promise<void>(resolve => {
      release = resolve
    })
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  const closeRemainingSubmittedEntries = (): void => {
    while (submittedOrder.length > 0) {
      const rem = submittedOrder.shift()!
      pendingByToken.delete(rem.token)
      cancelledTokens.delete(rem.token)
      if (rem.state !== 'finished') {
        rem.state = 'finished'
        rem.channel.close()
        rem.finished.resolve()
      }
    }
  }

  const rawHostEngine = createHostEngine<
    InternalPreparedTurn<TOptions, TFrame>
  >({
    getSessionId: () =>
      deps.defaultAlsScope.runInScope(() => deps.getSessionId()),
    hostOwnsPermissionMode: deps.hostOwnsPermissionMode,
    mirrorCommandLifecycleToSdk: deps.mirrorCommandLifecycleToSdk,
    onCommandLifecycle: deps.onCommandLifecycle
      ? (uuid, state) =>
          deps.defaultAlsScope.runInScope(() =>
            deps.onCommandLifecycle!(uuid, state),
          )
      : undefined,
    onControlIntent: deps.onControlIntent
      ? intent =>
          deps.defaultAlsScope.runInScope(() => deps.onControlIntent!(intent))
      : undefined,
    log: deps.log
      ? (msg, meta) =>
          deps.defaultAlsScope.runInScope(() => deps.log!(msg, meta))
      : undefined,
    shouldSkipTurn: intent => {
      const token =
        typeof intent[TURN_TOKEN_FIELD] === 'string'
          ? (intent[TURN_TOKEN_FIELD] as string)
          : undefined
      return token !== undefined && cancelledTokens.has(token)
    },
    onTurnSkipped: intent => {
      const token =
        typeof intent[TURN_TOKEN_FIELD] === 'string'
          ? (intent[TURN_TOKEN_FIELD] as string)
          : undefined
      if (token !== undefined) {
        cancelledTokens.delete(token)
        pendingByToken.delete(token)
      }
    },
    onDiscardTurn: intent => {
      const token =
        typeof intent[TURN_TOKEN_FIELD] === 'string'
          ? (intent[TURN_TOKEN_FIELD] as string)
          : undefined
      if (token !== undefined) {
        const entry = pendingByToken.get(token)
        pendingByToken.delete(token)
        cancelledTokens.delete(token)
        if (entry && entry.state !== 'finished') {
          entry.state = 'finished'
          entry.channel.close()
          entry.finished.resolve()
        }
      }
    },
    prepareTurn: intent => {
      const token =
        typeof intent[TURN_TOKEN_FIELD] === 'string'
          ? (intent[TURN_TOKEN_FIELD] as string)
          : undefined
      currentEngineTurnToken = token ?? RAW_TURN_MARKER
      const entry = token !== undefined ? pendingByToken.get(token) : undefined
      if (token !== undefined) {
        pendingByToken.delete(token)
      }
      // If this submitted entry was pulled directly via `for await (qe.hostEngine)`
      // rather than `pumpSubmittedTurns()`, detach it from `submittedOrder` and
      // close its unused channel so later `submitTurn()` calls never stall waiting
      // for an already-executed turn.
      if (entry !== undefined && activeEntry !== entry) {
        entry.state = 'consumed_directly'
        const idx = submittedOrder.indexOf(entry)
        if (idx !== -1) {
          submittedOrder.splice(idx, 1)
        }
        entry.channel.close()
        entry.finished.resolve()
      }

      const scope = entry?.scope ?? deps.defaultAlsScope
      try {
        return scope.runInScope(() => {
          if (entry) {
            return {
              prompt: entry.input.prompt,
              options: entry.input.options,
              alsScope: scope,
              entry,
              toolUseContext: {
                options: {},
                readFileState: deps.getReadFileState(),
              },
            }
          }
          const derivedOptions = {
            ...(intent.uuid !== undefined ? { uuid: intent.uuid } : {}),
            ...(intent.shouldQuery !== undefined
              ? { shouldQuery: intent.shouldQuery }
              : {}),
            ...(intent.origin !== undefined ? { origin: intent.origin } : {}),
          } as TOptions
          return {
            prompt: extractPromptFromHostTurnIntent(intent),
            options:
              Object.keys(derivedOptions).length > 0
                ? derivedOptions
                : undefined,
            alsScope: scope,
            toolUseContext: {
              options: {},
              readFileState: deps.getReadFileState(),
            },
          }
        })
      } catch (err) {
        if (entry) {
          entry.hasFatalError = true
          entry.fatalError = err
        }
        throw err
      }
    },
    runTurn: async function* (prepared, abortController) {
      let externalAc: AbortController | undefined
      let hasDistinctExternalAc = false
      const onExternalAbort = () => {
        if (!abortController.signal.aborted) {
          abortController.abort(externalAc?.signal.reason)
        }
      }
      const onEngineAbort = () => {
        if (
          getAbortReasonMessage(abortController.signal.reason) ===
            'refusal-fallback-edit' &&
          externalAc &&
          externalAc !== abortController &&
          !externalAc.signal.aborted
        ) {
          externalAc.abort(abortController.signal.reason)
        }
      }

      try {
        const scope = prepared.alsScope ?? deps.defaultAlsScope
        // Skip external abort controller rotation/bridging if HostEngine's
        // per-turn AbortController was already aborted (e.g. interrupt during
        // prepareTurn) so we neither swallow the interrupt nor prematurely
        // rotate an owned abort controller before the next turn.
        if (!abortController.signal.aborted) {
          externalAc = scope.runInScope(() =>
            deps.resolveExternalAbortController(),
          )
          hasDistinctExternalAc = Boolean(
            externalAc && externalAc !== abortController,
          )
          if (hasDistinctExternalAc && externalAc) {
            if (externalAc.signal.aborted) {
              abortController.abort(externalAc.signal.reason)
            } else {
              externalAc.signal.addEventListener('abort', onExternalAbort, {
                once: true,
              })
            }
            if (abortController.signal.aborted) {
              onEngineAbort()
            } else {
              abortController.signal.addEventListener('abort', onEngineAbort, {
                once: true,
              })
            }
          }
        }

        const permissionLayers = prepared.toolUseContext.permissionLayers
        const runtime: QueryEngineHostTurnRuntime = {
          abortController,
          ...(permissionLayers && permissionLayers.length > 0
            ? { permissionLayers }
            : {}),
          sticky: extractStickyControlFromLayers(permissionLayers),
        }

        activeTurnAbortController = abortController
        if (
          prepared.entry?.interruptRequested &&
          !abortController.signal.aborted
        ) {
          abortController.abort(
            typeof DOMException !== 'undefined'
              ? new DOMException('consumer-return', 'AbortError')
              : new Error('consumer-return'),
          )
        }
        const inner = scope.bindGenerator(() =>
          deps.executeTurn(prepared.prompt, prepared.options, runtime),
        )
        const terminal = yield* inner
        return terminal ?? undefined
      } catch (err) {
        if (prepared.entry) {
          prepared.entry.hasFatalError = true
          prepared.entry.fatalError = err
        }
        throw err
      } finally {
        if (activeTurnAbortController === abortController) {
          activeTurnAbortController = null
        }
        if (hasDistinctExternalAc) {
          externalAc?.signal.removeEventListener('abort', onExternalAbort)
          abortController.signal.removeEventListener('abort', onEngineAbort)
        }
      }
    },
  })

  // Bind the exposed HostEngine async-iterator and control methods to
  // `deps.defaultAlsScope` so direct `for await (const f of qe.hostEngine)`
  // iteration never escapes the engine's bound ALS session.
  const boundGenerator = deps.defaultAlsScope.bindGenerator(() => rawHostEngine)
  const hostEngine: HostEngine = {
    next: (...args: [] | [unknown]) =>
      withGeneratorLock(async () => {
        const step = await boundGenerator.next(...args)
        if (step.done) {
          currentEngineTurnToken = null
          closeRemainingSubmittedEntries()
        } else if (isResultFrame(step.value)) {
          currentEngineTurnToken = null
        }
        return step
      }),
    return: (...args: Parameters<typeof boundGenerator.return>) =>
      Promise.resolve(boundGenerator.return(...args)).finally(() => {
        currentEngineTurnToken = null
        closeRemainingSubmittedEntries()
      }),
    throw: (err?: unknown) =>
      Promise.resolve(boundGenerator.throw(err)).finally(() => {
        currentEngineTurnToken = null
        closeRemainingSubmittedEntries()
      }),
    [Symbol.asyncIterator]() {
      return hostEngine
    },
    async [Symbol.asyncDispose]() {
      await hostEngine.return(undefined)
    },
    streamInput: source =>
      deps.defaultAlsScope.runInScope(() => rawHostEngine.streamInput(source)),
    close: () => deps.defaultAlsScope.runInScope(() => rawHostEngine.close()),
    interrupt: (reason, source) =>
      deps.defaultAlsScope.runInScope(() =>
        rawHostEngine.interrupt(reason, source),
      ),
    setModel: model =>
      deps.defaultAlsScope.runInScope(() => rawHostEngine.setModel(model)),
    setPermissionMode: mode =>
      deps.defaultAlsScope.runInScope(() =>
        rawHostEngine.setPermissionMode(mode),
      ),
    setMaxThinkingTokens: max =>
      deps.defaultAlsScope.runInScope(() =>
        rawHostEngine.setMaxThinkingTokens(max),
      ),
    applyFlagSettings: settings =>
      deps.defaultAlsScope.runInScope(() =>
        rawHostEngine.applyFlagSettings(settings),
      ),
    seedReadState: (path, seed) =>
      deps.defaultAlsScope.runInScope(() =>
        rawHostEngine.seedReadState(path, seed),
      ),
    turnCount: () => rawHostEngine.turnCount(),
    isClosed: () => rawHostEngine.isClosed(),
    pendingTurnCount: () => rawHostEngine.pendingTurnCount(),
    dispatch: intent =>
      deps.defaultAlsScope.runInScope(() => rawHostEngine.dispatch(intent)),
  }

  async function pumpSubmittedTurns(): Promise<void> {
    if (pumpRunning) return
    pumpRunning = true
    try {
      while (true) {
        const outcome = await withGeneratorLock(async () => {
          while (
            submittedOrder.length > 0 &&
            submittedOrder[0]!.state !== 'queued'
          ) {
            submittedOrder.shift()
          }
          const hasDemand = submittedOrder.some(
            e => e.state === 'queued' && e.consumerStarted,
          )
          if (!hasDemand) {
            return 'stop' as const
          }
          const entry = submittedOrder.shift()!
          entry.state = 'pumping'
          activeEntry = entry
          let engineDone = false
          try {
            while (true) {
              const step = await entry.scope.runInScope(() =>
                rawHostEngine.next(),
              )
              if (step.done) {
                currentEngineTurnToken = null
                engineDone = true
                break
              }
              const frame = step.value
              if (isCommandLifecycleFrame(frame)) {
                continue
              }
              const belongsToEntry = currentEngineTurnToken === entry.token
              const terminal = isResultFrame(frame)
              if (terminal) {
                currentEngineTurnToken = null
                if (!belongsToEntry) {
                  continue
                }
                if (entry.hasFatalError && !entry.consumerClosed) {
                  entry.channel.fail(entry.fatalError)
                } else {
                  if (!entry.consumerClosed) {
                    entry.channel.push(frame as TFrame)
                  }
                  entry.channel.close()
                }
                break
              }
              if (belongsToEntry && !entry.consumerClosed) {
                entry.channel.push(frame as TFrame)
              }
            }
            if (engineDone) {
              if (entry.hasFatalError && !entry.consumerClosed) {
                entry.channel.fail(entry.fatalError)
              } else {
                entry.channel.close()
              }
            }
          } catch (err) {
            currentEngineTurnToken = null
            if (!entry.consumerClosed) {
              entry.channel.fail(err)
            } else {
              entry.channel.close()
            }
          } finally {
            pendingByToken.delete(entry.token)
            cancelledTokens.delete(entry.token)
            entry.state = 'finished'
            if (activeEntry === entry) {
              activeEntry = null
            }
            entry.finished.resolve()
          }
          if (engineDone) {
            closeRemainingSubmittedEntries()
            return 'stop' as const
          }
          return 'continue' as const
        })
        if (outcome === 'stop') {
          break
        }
      }
    } finally {
      pumpRunning = false
      if (submittedOrder.some(e => e.state === 'queued' && e.consumerStarted)) {
        void pumpSubmittedTurns()
      }
    }
  }

  function submitTurn(
    input: QueryEngineHostTurnInput<TOptions>,
  ): AsyncGenerator<TFrame, void, unknown> {
    const scope = input.alsScope ?? deps.defaultAlsScope
    const wasClosed = rawHostEngine.isClosed()
    const turnToken = wasClosed ? undefined : randomUUID()
    let entry: SubmittedTurnEntry<TOptions, TFrame> | undefined
    if (turnToken !== undefined) {
      entry = {
        token: turnToken,
        input,
        scope,
        channel: createTurnFrameChannel<TFrame>(),
        finished: createDeferredVoid(),
        state: 'queued',
        consumerStarted: false,
        consumerClosed: false,
        interruptRequested: false,
        hasFatalError: false,
        fatalError: undefined,
      }
      pendingByToken.set(turnToken, entry)
      submittedOrder.push(entry)
    }

    // Eagerly dispatch into HostEngine inside the turn's captured ALS scope so
    // closed-gate warnings, pendingTurnCount(), interrupt().still_queued, and
    // command_lifecycle('queued') reflect submission immediately.
    scope.runInScope(() => {
      rawHostEngine.dispatch({
        type: 'turn',
        ...(input.options?.uuid !== undefined
          ? { uuid: input.options.uuid }
          : {}),
        ...(input.options?.shouldQuery !== undefined
          ? { shouldQuery: input.options.shouldQuery }
          : {}),
        ...(input.options?.origin !== undefined
          ? { origin: input.options.origin }
          : {}),
        ...(turnToken !== undefined ? { [TURN_TOKEN_FIELD]: turnToken } : {}),
      })
    })

    if (wasClosed || entry === undefined) {
      return (async function* emptyDroppedTurn(): AsyncGenerator<
        TFrame,
        void,
        unknown
      > {})()
    }

    const turnEntry = entry
    let sawTerminalResult = false
    let genClosed = false

    const finishConsumer = async (): Promise<void> => {
      if (genClosed) return
      genClosed = true
      turnEntry.consumerClosed = true
      if (turnEntry.state === 'queued') {
        turnEntry.state = 'cancelled_before_start'
        cancelledTokens.add(turnEntry.token)
        pendingByToken.delete(turnEntry.token)
        turnEntry.channel.close()
        turnEntry.finished.resolve()
        return
      }
      if (turnEntry.state === 'pumping' && !sawTerminalResult) {
        turnEntry.interruptRequested = true
        if (
          activeEntry === turnEntry &&
          currentEngineTurnToken === turnEntry.token
        ) {
          await turnEntry.scope.runInScope(() =>
            rawHostEngine.interrupt('consumer-return'),
          )
        }
        await turnEntry.finished.promise
      }
    }

    const generator: AsyncGenerator<TFrame, void, unknown> = {
      async next(): Promise<IteratorResult<TFrame, void>> {
        if (genClosed) {
          return { done: true, value: undefined }
        }
        if (!turnEntry.consumerStarted) {
          turnEntry.consumerStarted = true
          void pumpSubmittedTurns()
        }
        const item = await turnEntry.channel.take()
        if (item.kind === 'done') {
          genClosed = true
          turnEntry.consumerClosed = true
          return { done: true, value: undefined }
        }
        if (item.kind === 'error') {
          genClosed = true
          turnEntry.consumerClosed = true
          throw item.error
        }
        if (isResultFrame(item.value)) {
          sawTerminalResult = true
        }
        return { done: false, value: item.value }
      },
      async return(): Promise<IteratorResult<TFrame, void>> {
        await finishConsumer()
        return { done: true, value: undefined }
      },
      async throw(err?: unknown): Promise<IteratorResult<TFrame, void>> {
        await finishConsumer()
        throw err
      },
      [Symbol.asyncIterator]() {
        return generator
      },
      async [Symbol.asyncDispose]() {
        await finishConsumer()
      },
    }

    return generator
  }

  return {
    hostEngine,
    submitTurn,
    hasActiveTurn: () =>
      activeTurnAbortController !== null || currentEngineTurnToken !== null,
  }
}

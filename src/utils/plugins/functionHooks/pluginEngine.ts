/**
 * Function hooks submodule: pluginEngine
 * Extracted from src/utils/plugins/functionHooksModules.ts.
 */
import { randomUUID } from 'crypto'
import { logForDebugging } from '../../debug.js'
import { toUiSelection } from '../uiSelectionRowHolding.js'
import vm, { type Context, type SyntheticModule } from 'vm'
import {
  AGENT_NAME_RE,
  AGENT_SPAWN_DESC_WORDS,
  AGENT_TOOL_NAME,
  ATOM_BRAND,
  CLAUDE_CODE_EXPORTS,
  DERIVED_BRAND,
  EMPTY_MODEL_USAGE,
  SUPPRESSED_PROXY_SKIP,
  UI_ASK_DEFAULTS,
  UI_ASK_HEADER_WIDTH,
  UI_ASK_MAX_OPTIONS,
  UI_ASK_MIN_OPTIONS,
  UI_ASK_NO_ANSWER_CAP,
  UPDATE_TRIES_MAX,
  WASM_BYTE_LIMIT,
  _t,
  clockMs,
  cloneIn,
  configValueCheck,
  isAbortSignal,
  isEventRecord,
  normalizeModelCompleteInput,
  pickAgentRegister,
  promptFillPayload,
  sessionMessagesCheck,
  sessionMessagesPayload,
  sessionSendCheck,
  sessionSendPayload,
  storeJsonValue,
  suppressedRemovedMessage,
  validateWasmNoSharedMemory,
} from './constants.js'
import { runFunctionHookChain } from './hookChain.js'
import { handleHostOp } from './hostOp.js'
import {
  activeHookOriginAls,
  activeHookServingAls,
  fhState,
  getResolvedAnswer,
  moduleTierRank,
  readStateRef,
  runtimeBridge,
  waitForWorkerReplacement,
} from './state.js'
import type {
  DerivedMemo,
  FrozenAtom,
  FrozenDerived,
  HookOriginEntry,
  StateAtomRef,
} from './types.js'
import { fillWithheldUiResolveTable, makeUiResolveTable } from './uiResolve.js'
import {
  blitPayload,
  uiRenderArgCheck,
  validatePromptDecorations,
} from './uiValidation.js'

/**
 * Official 2.1.334 (`Sd`, #171): attach worker-side idempotent `dispose()`
 * calling `registration.dispose` host op so no function is ever sent over MessagePort.
 */
function attachRegistrationDispose(
  environmentId: string,
  kind: 'agent' | 'command' | 'tool',
  name: string,
  result: unknown,
): unknown {
  if (!isEventRecord(result)) return result
  let disposed = false
  const dispose = (): Promise<unknown> => {
    if (disposed) return Promise.resolve(undefined)
    disposed = true
    return hostOp(environmentId, 'registration.dispose', [{ kind, name }])
  }
  return { ...result, dispose }
}

/**
 * densable `Kg` `$.agent`: list the task registry, register a plugin agent
 * as `{plugin}:{name}`, spawn the Agent tool in the background.
 */
function engineAgent(
  plugin: string,
  environmentId: string,
): Record<string, unknown> {
  return {
    list: () => hostOp(environmentId, 'agent.list', [{}]),
    limits: () => hostOp(environmentId, 'agent.limits', [{}]),
    call: async (input: unknown, opts?: unknown) => {
      const rec = isEventRecord(opts) ? opts : undefined
      const signal = rec?.signal
      if (signal !== undefined && !isAbortSignal(signal)) {
        throw new Error(
          `${plugin}: $.agent.call options.signal must be an AbortSignal`,
        )
      }
      const isAborted = (): boolean => signal?.aborted === true
      if (isAborted()) {
        return { deny: 'aborted' }
      }
      try {
        const res = await (signal !== undefined && isEventRecord(input)
          ? hostOpWithSignal(environmentId, 'agent.call', input, signal)
          : hostOp(environmentId, 'agent.call', [input]))
        if (
          isAborted() &&
          (!isEventRecord(res) ||
            res.deny !== undefined ||
            res.isError === true)
        ) {
          return { deny: 'aborted' }
        }
        return res
      } catch (err) {
        if (isAborted()) {
          return { deny: 'aborted' }
        }
        throw err
      }
    },
    register: (input: unknown) => {
      const picked = pickAgentRegister(input)
      const name = picked?.name
      if (
        picked === undefined ||
        typeof name !== 'string' ||
        !AGENT_NAME_RE.test(name)
      ) {
        return Promise.reject(
          new Error(
            `${plugin}: $.agent.register takes { name, description, prompt, ... }; name is letters, digits, _ or - (up to 64)`,
          ),
        )
      }
      return hostOp(environmentId, 'agent.register', [picked]).then(res =>
        attachRegistrationDispose(environmentId, 'agent', name, res),
      )
    },
    spawn: async (input: unknown) => {
      const rec = isEventRecord(input) ? input : undefined
      const prompt = rec?.prompt
      if (
        rec === undefined ||
        typeof prompt !== 'string' ||
        prompt.trim() === ''
      ) {
        throw new Error(
          `${plugin}: $.agent.spawn takes { prompt, ... } (a non-empty prompt)`,
        )
      }
      const description =
        typeof rec.description === 'string'
          ? rec.description
          : prompt.split(/\s+/).slice(0, AGENT_SPAWN_DESC_WORDS).join(' ')
      const raw = await hostOp(environmentId, 'agent.spawn', [
        {
          tool: AGENT_TOOL_NAME,
          prompt,
          description,
          run_in_background: true,
          ...(rec.model !== undefined && { model: rec.model }),
          ...(rec.subagentType !== undefined && {
            subagent_type: rec.subagentType,
          }),
          ...(rec.name !== undefined && { name: rec.name }),
          ...(rec.cwd !== undefined && { cwd: rec.cwd }),
        },
      ])
      const reply = isEventRecord(raw) ? raw : undefined
      const deny =
        (typeof reply?.deny === 'string' ? reply.deny : undefined) ??
        (reply?.isError === true
          ? typeof reply.text === 'string'
            ? reply.text
            : String(reply.text ?? '')
          : undefined)
      if (deny !== undefined) return { deny }
      const result = isEventRecord(reply?.result) ? reply.result : reply
      const agentId = isEventRecord(result)
        ? typeof result.agentId === 'string'
          ? result.agentId
          : undefined
        : undefined
      const resolved =
        isEventRecord(result) && typeof result.resolvedModel === 'string'
          ? result.resolvedModel
          : undefined
      const model =
        resolved ??
        (typeof rec.model === 'string' ? rec.model : undefined) ??
        'inherit'
      return {
        model,
        ...(agentId !== undefined && { agentId }),
      }
    },
  }
}

/** densable `sg` `$.config`: list() then set({ key, value }). */
function engineConfig(
  plugin: string,
  environmentId: string,
): Record<string, unknown> {
  return {
    list: () => hostOp(environmentId, 'config.list', [{}]),
    set: (input: unknown) => {
      const rec = isEventRecord(input) ? input : undefined
      const key = rec?.key
      const value = rec?.value
      if (
        typeof key !== 'string' ||
        key === '' ||
        configValueCheck(value) !== undefined
      ) {
        return Promise.reject(
          new Error(
            `${plugin}: $.config.set takes { key, value } (the key as $.config.list names it; the value a boolean, a string, a number or a list of strings)`,
          ),
        )
      }
      const normalizedValue = Array.isArray(value)
        ? (() => {
            const copy: string[] = []
            for (let i = 0; i < value.length; i += 1) {
              copy.push(value[i] as string)
            }
            return copy
          })()
        : value
      return hostOp(environmentId, 'config.set', [
        { key, value: normalizedValue },
      ])
    },
  }
}

/** densable `_g` `$.settings`: read only. */
function engineSettings(
  plugin: string,
  environmentId: string,
): Record<string, unknown> {
  return {
    read: (input?: unknown) => {
      const source = isEventRecord(input) ? input.source : undefined
      const key = isEventRecord(input) ? input.key : undefined
      if (
        (input !== undefined && !isEventRecord(input)) ||
        (key !== undefined && typeof key !== 'string')
      ) {
        return Promise.reject(
          new Error(
            `${plugin}: $.settings.read takes { source }, { key } or nothing`,
          ),
        )
      }
      return hostOp(
        environmentId,
        'settings.read',
        source !== undefined ? [{ source }] : [{}],
      ).then(res => {
        if (key === undefined) return res
        if (!isEventRecord(res)) return undefined
        return Object.entries(res).find(([k]) => k === key)?.[1]
      })
    },
  }
}

/**
 * densable `ng` `$.command`: register a slash name, list session+plugin
 * commands, run by queuing `/${command}`.
 */
function engineCommand(
  plugin: string,
  environmentId: string,
): Record<string, unknown> {
  return {
    list: () => hostOp(environmentId, 'command.list', [{}]),
    register: (input: unknown) => {
      const rec = isEventRecord(input)
        ? {
            name: input.name,
            description: input.description,
            argumentHint: input.argumentHint,
            immediate: input.immediate,
          }
        : undefined
      const name = rec?.name
      if (
        rec === undefined ||
        typeof name !== 'string' ||
        !AGENT_NAME_RE.test(name)
      ) {
        return Promise.reject(
          new Error(
            `${plugin}: $.command.register takes { name, description, argumentHint?, immediate? }; name is letters, digits, _ or - (up to 64)`,
          ),
        )
      }
      const { description, argumentHint, immediate } = rec
      if (typeof description !== 'string' || description.trim() === '') {
        return Promise.reject(
          new Error(
            `${plugin}: $.command.register: ${name} needs a description (what the menu shows)`,
          ),
        )
      }
      return hostOp(environmentId, 'command.register', [
        {
          name,
          description,
          ...(argumentHint !== undefined && { argumentHint }),
          ...(immediate !== undefined && { immediate }),
        },
      ]).then(res =>
        attachRegistrationDispose(environmentId, 'command', name, res),
      )
    },
    run: (input: unknown) => {
      const rec = isEventRecord(input)
        ? { command: input.command, args: input.args }
        : undefined
      const command = rec?.command
      if (typeof command !== 'string' || command === '') {
        return Promise.reject(
          new Error(
            `${plugin}: $.command.run takes { command, args? } (the command's name without the slash)`,
          ),
        )
      }
      return hostOp(environmentId, 'command.run', [
        { command, args: rec?.args ?? '' },
      ])
    },
  }
}

/**
 * densable `Wg` `$.tool`: register a plugin tool, list the session tools,
 * call/check through the host.
 */
function engineTool(
  plugin: string,
  environmentId: string,
): Record<string, unknown> {
  return {
    register: (input: unknown) => {
      if (
        !isEventRecord(input) ||
        typeof input.name !== 'string' ||
        !AGENT_NAME_RE.test(input.name)
      ) {
        return Promise.reject(
          new Error(
            `${plugin}: $.tool.register takes { name, description, inputSchema?, isDeferred? }; name is letters, digits, _ or - (up to 64)`,
          ),
        )
      }
      if (
        typeof input.description !== 'string' ||
        input.description.trim() === ''
      ) {
        return Promise.reject(
          new Error(
            `${plugin}: $.tool.register: ${input.name} needs a description (what the model reads)`,
          ),
        )
      }
      if (
        input.isDeferred !== undefined &&
        typeof input.isDeferred !== 'boolean'
      ) {
        return Promise.reject(
          new Error(
            `${plugin}: $.tool.register: ${input.name}'s isDeferred must be true or false`,
          ),
        )
      }
      const schema = input.inputSchema ?? { type: 'object' }
      if (!isEventRecord(schema)) {
        return Promise.reject(
          new Error(
            `${plugin}: $.tool.register: ${input.name}'s inputSchema must be a JSON schema object`,
          ),
        )
      }
      return hostOp(environmentId, 'tool.register', [
        {
          name: input.name,
          description: input.description,
          inputSchema: { type: 'object', ...schema },
          ...(input.isDeferred !== undefined && {
            isDeferred: input.isDeferred,
          }),
          ...(input.isReadOnly !== undefined && {
            isReadOnly: input.isReadOnly,
          }),
          ...(input.isConcurrencySafe !== undefined && {
            isConcurrencySafe: input.isConcurrencySafe,
          }),
          ...(input.isDestructive !== undefined && {
            isDestructive: input.isDestructive,
          }),
          ...(input.runsCode !== undefined && { runsCode: input.runsCode }),
          ...(input.searchHint !== undefined && {
            searchHint: input.searchHint,
          }),
          ...(input.whenToUse !== undefined && { whenToUse: input.whenToUse }),
          ...(input.title !== undefined && { title: input.title }),
        },
      ]).then(res =>
        attachRegistrationDispose(
          environmentId,
          'tool',
          String(input.name),
          res,
        ),
      )
    },
    list: () => hostOp(environmentId, 'tool.list', [{}]),
    call: async (input: unknown) => {
      if (!isEventRecord(input)) {
        throw new Error(`${plugin}: $.tool.call: input must be an object`)
      }
      if (typeof input.tool !== 'string' || input.tool.length === 0) {
        throw new Error(
          `${plugin}: $.tool.call takes the event's input: { tool, ...args }`,
        )
      }
      return hostOp(environmentId, 'tool.call', [input])
    },
    check: (input: unknown) =>
      isEventRecord(input) &&
      typeof input.tool === 'string' &&
      input.tool.length > 0 &&
      isEventRecord(input.input)
        ? hostOp(environmentId, 'tool.check', [
            { tool: input.tool, input: input.input },
          ])
        : Promise.reject(
            new Error(
              `${plugin}: $.tool.check takes { tool, input }: the tool's name and its arguments, an object`,
            ),
          ),
  }
}

/** densable `Sg` — `$.prompt`. */
function Sg(plugin: string, environmentId: string): Record<string, unknown> {
  return {
    submit: (input: unknown) => {
      const rec = isEventRecord(input) ? input : undefined
      const attachments = rec?.attachments
      // densable `Boo`: empty → slash (`JMe`) → attachments (`n&&n.length>0`).
      return _t(input, plugin, 'prompt.submit').then(text => {
        if (text.trim() === '') {
          return Promise.reject(
            new Error(
              `${plugin}: $.prompt.submit takes { text } (a non-empty prompt)`,
            ),
          )
        }
        if (text.trimStart().startsWith('/')) {
          return Promise.reject(
            new Error(
              `${plugin}: $.prompt.submit submits a prompt to the model; a text beginning with / would run a command as the user; run one with $.command.run({ command })`,
            ),
          )
        }
        if (Array.isArray(attachments) && attachments.length > 0) {
          return Promise.reject(
            new Error(
              `${plugin}: $.prompt.submit takes text alone; attachments cannot be submitted`,
            ),
          )
        }
        return hostOp(environmentId, 'prompt.submit', [
          {
            text,
            ...(rec?.asUser === true ? { asUser: true } : {}),
            ...(rec?.consent !== undefined ? { consent: rec.consent } : {}),
            ...(rec?.wait !== undefined ? { wait: rec.wait } : {}),
          },
        ])
      })
    },
    read: () => hostOp(environmentId, 'prompt.read', [{}]),
    media: (input: unknown) => hostOp(environmentId, 'prompt.media', [input]),
    fill: (input: unknown) =>
      promptFillPayload(input, plugin).then(payload =>
        hostOp(environmentId, 'prompt.fill', [payload]),
      ),
    paint: (input: unknown) => {
      const rec = isEventRecord(input) ? input : undefined
      const text = rec?.text
      const decorations = rec?.decorations
      if (!Array.isArray(decorations)) {
        return Promise.reject(
          new Error(
            `${plugin}: $.prompt.paint takes { decorations } (an array of { start, end } runs)`,
          ),
        )
      }
      if (
        typeof text !== 'string' &&
        !(text === undefined && decorations.length === 0)
      ) {
        return Promise.reject(
          new Error(
            `${plugin}: $.prompt.paint takes { text } (a string, the draft the runs were computed for)`,
          ),
        )
      }
      const decErr = validatePromptDecorations(decorations)
      if (decErr !== undefined) {
        return Promise.reject(new Error(`${plugin}: $.prompt.paint ${decErr}`))
      }
      return hostOp(environmentId, 'prompt.paint', [
        {
          ...(typeof text === 'string' ? { text } : {}),
          decorations,
        },
      ])
    },
    suggest: (input: unknown) =>
      _t(input, plugin, 'prompt.suggest').then(text =>
        hostOp(environmentId, 'prompt.suggest', [{ text }]),
      ),
    compose: (input?: unknown) =>
      input === undefined || isEventRecord(input)
        ? hostOp(environmentId, 'prompt.compose', [
            input === undefined ? {} : { ...input },
          ])
        : Promise.reject(
            new Error(
              `${plugin}: $.prompt.compose takes the facts to compose for ({ tools, traits, ... }), or nothing`,
            ),
          ),
  }
}

/** densable `Gg` / `Ld` — `$.turn.{abort, background}`. */
function Gg(plugin: string, environmentId: string): Record<string, unknown> {
  const turnOp = (op: 'turn.abort' | 'turn.background') => (input: unknown) => {
    const turnId = isEventRecord(input) ? input.turnId : undefined
    if (typeof turnId !== 'string' || turnId === '') {
      return Promise.reject(
        new Error(
          `${plugin}: $.${op} takes { turnId } (the id turn.start carried)`,
        ),
      )
    }
    return hostOp(environmentId, op, [{ turnId }])
  }
  return {
    abort: turnOp('turn.abort'),
    background: turnOp('turn.background'),
  }
}

/** Official `rl` (`chunk-xnahrsve.js`) — `$.vcs`. */
function engineVcs(environmentId: string): Record<string, unknown> {
  return {
    detect: (input: unknown) =>
      hostOp(environmentId, 'vcs.detect', [
        { path: isEventRecord(input) ? input.path : undefined },
      ]),
    diff: (input: unknown) => {
      const rec = isEventRecord(input) ? input : {}
      return hostOp(environmentId, 'vcs.diff', [
        {
          path: rec.path,
          vcs: rec.vcs,
          base: rec.base,
          ...(rec.paths !== undefined && { paths: rec.paths }),
          ...(rec.isStatOnly !== undefined && { isStatOnly: rec.isStatOnly }),
        },
      ])
    },
    isolate: (input: unknown) => hostOp(environmentId, 'vcs.isolate', [input]),
    list: (input: unknown) => hostOp(environmentId, 'vcs.list', [input]),
    status: (input: unknown) => hostOp(environmentId, 'vcs.status', [input]),
    release: (input: unknown) => hostOp(environmentId, 'vcs.release', [input]),
  }
}

/** Official `il` + `VHo` (`chunk-xnahrsve.js`) — `$.wasm`. */
function engineWasm(
  plugin: string,
  environmentId: string,
): Record<string, unknown> {
  return {
    compile: async (source: unknown): Promise<WebAssembly.Module> => {
      let payload: Record<string, unknown>
      if (typeof source === 'string') {
        payload = { path: source }
      } else if (source instanceof ArrayBuffer) {
        if (source.byteLength > WASM_BYTE_LIMIT) {
          throw new RangeError(
            `${plugin}: $.wasm.compile takes at most ${WASM_BYTE_LIMIT} bytes`,
          )
        }
        payload = { bytes: new Uint8Array(source.slice(0)) }
      } else if (ArrayBuffer.isView(source)) {
        if (source.byteLength > WASM_BYTE_LIMIT) {
          throw new RangeError(
            `${plugin}: $.wasm.compile takes at most ${WASM_BYTE_LIMIT} bytes`,
          )
        }
        const copy = new Uint8Array(source.byteLength)
        copy.set(
          new Uint8Array(source.buffer, source.byteOffset, source.byteLength),
        )
        payload = { bytes: copy }
      } else {
        throw new TypeError(
          `${plugin}: $.wasm.compile takes a literal path, or bytes as an ArrayBuffer or a view of one`,
        )
      }
      const raw = await hostOp(environmentId, 'wasm.compile', [payload])
      const rawBytes = isEventRecord(raw) ? raw.bytes : undefined
      let bytes: Uint8Array
      if (rawBytes instanceof Uint8Array) {
        bytes = rawBytes
      } else if (ArrayBuffer.isView(rawBytes)) {
        bytes = new Uint8Array(
          rawBytes.buffer,
          rawBytes.byteOffset,
          rawBytes.byteLength,
        )
      } else if (rawBytes instanceof ArrayBuffer) {
        bytes = new Uint8Array(rawBytes)
      } else {
        throw new Error(`${plugin}: $.wasm.compile: host returned no bytes`)
      }
      const sharedErr = validateWasmNoSharedMemory(bytes)
      if (sharedErr !== undefined) {
        throw new Error(`${plugin}: $.wasm.compile: ${sharedErr}`)
      }
      const owned = new Uint8Array(bytes.byteLength)
      owned.set(bytes)
      return WebAssembly.compile(owned)
    },
  }
}

/** Official `eu` (`chunk-xnahrsve.js`) — `$.decision`. */
function engineDecision(environmentId: string): Record<string, unknown> {
  return {
    ask: (input: unknown, opts?: unknown) => {
      const payload = isEventRecord(input) ? { ...input } : {}
      const signal =
        isEventRecord(opts) && isAbortSignal(opts.signal)
          ? opts.signal
          : undefined
      return signal !== undefined
        ? hostOpWithSignal(environmentId, 'decision.ask', payload, signal)
        : hostOp(environmentId, 'decision.ask', [payload])
    },
  }
}

/** Official `ou` (`chunk-xnahrsve.js`) — `$.feedback`. */
function engineFeedback(environmentId: string): Record<string, unknown> {
  return {
    review: (input: unknown) =>
      hostOp(environmentId, 'feedback.review', [
        isEventRecord(input) ? { ...input } : {},
      ]),
    draft: (input: unknown) =>
      hostOp(environmentId, 'feedback.draft', [
        isEventRecord(input) ? { ...input } : {},
      ]),
    discard: (input: unknown) =>
      hostOp(environmentId, 'feedback.discard', [
        isEventRecord(input) ? { ...input } : {},
      ]),
  }
}

/** densable `Ng` — `$.store` (string key, not `{ key }`). */
function engineStore(
  plugin: string,
  environmentId: string,
): Record<string, unknown> {
  const keyOf = (value: unknown, method: string): string => {
    if (typeof value !== 'string' || value === '') {
      throw new Error(
        `${plugin}: $.store.${method} takes a non-empty string key`,
      )
    }
    return value
  }
  return {
    get: async (key: unknown, opts?: unknown) => {
      const rec = isEventRecord(opts) ? opts : undefined
      return hostOp(environmentId, 'store.get', [
        {
          key: keyOf(key, 'get'),
          ...(rec?.isVersioned === true ? { isVersioned: true } : {}),
        },
      ])
    },
    set: async (key: unknown, value: unknown, opts?: unknown) => {
      const rec = isEventRecord(opts) ? opts : undefined
      return hostOp(environmentId, 'store.set', [
        {
          key: keyOf(key, 'set'),
          value: storeJsonValue(value, plugin),
          ...(typeof rec?.ifVersion === 'number'
            ? { ifVersion: rec.ifVersion }
            : {}),
        },
      ])
    },
    delete: async (key: unknown, opts?: unknown) => {
      const rec = isEventRecord(opts) ? opts : undefined
      return hostOp(environmentId, 'store.delete', [
        {
          key: keyOf(key, 'delete'),
          ...(typeof rec?.ifVersion === 'number'
            ? { ifVersion: rec.ifVersion }
            : {}),
        },
      ])
    },
    keys: () => hostOp(environmentId, 'store.keys', [{}]),
  }
}

/** densable `bd` — `$.clock` after/every take `(ms, fn)`. */
function engineClock(
  plugin: string,
  environmentId: string,
): Record<string, unknown> {
  const schedule = (
    op: 'after' | 'every',
    ms: unknown,
    fn: unknown,
    shouldRepeat: boolean,
  ): { cancel: () => void } => {
    if (typeof fn !== 'function') {
      throw new Error(`${plugin}: $.clock.${op} takes a function`)
    }
    const delay = clockMs(ms, plugin, op)
    let timer: ReturnType<typeof setTimeout> | undefined
    let cancelled = false
    const handle = {
      cancel() {
        cancelled = true
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
        const at = fhState().clockCallbacks.findIndex(
          entry => entry.cancel === handle.cancel,
        )
        if (at >= 0) fhState().clockCallbacks.splice(at, 1)
      },
    }
    const tick = (): void => {
      if (cancelled || timer === undefined) return
      void Promise.resolve((fn as () => unknown)()).catch((err: unknown) => {
        const why = err instanceof Error ? err.message : String(err)
        console.warn(`${plugin}: $.clock.${op}: the callback threw: ${why}`)
      })
      if (shouldRepeat && !cancelled) {
        timer = setTimeout(tick, delay)
        timer.unref?.()
      } else {
        handle.cancel()
      }
    }
    fhState().clockCallbacks.push(handle)
    void hostOp(environmentId, shouldRepeat ? 'clock.every' : 'clock.after', [
      { ms: delay },
    ])
      .then(() => {
        if (cancelled) return
        timer = setTimeout(tick, 0)
        timer.unref?.()
      })
      .catch((err: unknown) => {
        handle.cancel()
        logForDebugging(
          `${plugin}: $.clock.${op} scheduling failed: ${err instanceof Error ? err.message : String(err)}`,
          { level: 'warn' },
        )
      })
    return handle
  }
  return {
    now: () => hostOp(environmentId, 'clock.now', [{}]),
    sleep: (ms: unknown, opts?: unknown) => {
      const delay = clockMs(ms, plugin, 'sleep')
      const rec = isEventRecord(opts) ? opts : undefined
      if (rec?.signal !== undefined && !isAbortSignal(rec.signal)) {
        return Promise.reject(
          new Error(
            `${plugin}: $.clock.sleep options.signal must be an AbortSignal`,
          ),
        )
      }
      return hostOpWithSignal(
        environmentId,
        'clock.sleep',
        { ms: delay },
        rec?.signal,
      )
    },
    after: (ms: unknown, fn: unknown) => schedule('after', ms, fn, false),
    every: (ms: unknown, fn: unknown) => schedule('every', ms, fn, true),
  }
}

/** densable `og` `$.audio`. */
function engineAudio(
  plugin: string,
  environmentId: string,
  root?: string,
): Record<string, unknown> {
  return {
    play: (clip: unknown, opts?: unknown) => {
      const rec = isEventRecord(opts) ? opts : {}
      const signal = rec.signal
      const shouldLoop = rec.shouldLoop
      const gain = rec.gain
      if (signal !== undefined && !isAbortSignal(signal)) {
        return Promise.reject(
          new Error(
            `${plugin}: $.audio.play options.signal must be an AbortSignal`,
          ),
        )
      }
      if (shouldLoop === true && signal === undefined) {
        return Promise.reject(
          new Error(
            `${plugin}: $.audio.play with shouldLoop needs options.signal: the clip repeats until it aborts`,
          ),
        )
      }
      return hostOpWithSignal(
        environmentId,
        'audio.play',
        {
          clip,
          shouldLoop: shouldLoop === true,
          gain,
          root,
        },
        signal,
      )
    },
    speak: (text: unknown, opts?: unknown) => {
      const rec = isEventRecord(opts) ? opts : undefined
      return hostOp(environmentId, 'audio.speak', [
        {
          text: String(text),
          ...(rec?.voice !== undefined && { voice: rec.voice }),
        },
      ])
    },
  }
}

/** densable `ag` `$.fs` including ancestors, remove, rename, copy, CAS, byte writes. */
function engineFs(environmentId: string): Record<string, unknown> {
  return {
    read: (path: unknown, opts?: unknown) => {
      const rec = isEventRecord(opts) ? opts : undefined
      const as = rec?.as
      return hostOp(environmentId, 'fs.read', [
        {
          path,
          as: as ?? 'text',
          ...(rec?.offset !== undefined ? { offset: rec.offset } : {}),
          ...(rec?.length !== undefined ? { length: rec.length } : {}),
        },
      ])
    },
    write: (path: unknown, text: unknown, opts?: unknown) => {
      const rec = isEventRecord(opts) ? opts : undefined
      return hostOp(environmentId, 'fs.write', [
        {
          path,
          text,
          ...(typeof rec?.ifVersion === 'number'
            ? { ifVersion: rec.ifVersion }
            : {}),
        },
      ])
    },
    remove: (path: unknown, opts?: unknown) => {
      const rec = isEventRecord(opts) ? opts : undefined
      return hostOp(environmentId, 'fs.remove', [
        {
          path,
          ...(typeof rec?.ifVersion === 'number'
            ? { ifVersion: rec.ifVersion }
            : {}),
        },
      ])
    },
    rename: (from: unknown, to: unknown) =>
      hostOp(environmentId, 'fs.rename', [{ from, to }]),
    copy: (from: unknown, to: unknown) =>
      hostOp(environmentId, 'fs.copy', [{ from, to }]),
    list: (path: unknown = '.') => hostOp(environmentId, 'fs.list', [{ path }]),
    exists: (path: unknown) => hostOp(environmentId, 'fs.exists', [{ path }]),
    stat: (path: unknown, opts?: unknown) => {
      const resolveFlag = isEventRecord(opts) ? opts.resolve : undefined
      return hostOp(environmentId, 'fs.stat', [
        { path, resolve: resolveFlag ?? false },
      ])
    },
    ancestors: (input: unknown) => {
      const rec = isEventRecord(input) ? input : undefined
      return hostOp(environmentId, 'fs.ancestors', [
        {
          names: rec?.names,
          ...(rec?.of !== undefined && { of: rec.of }),
          ...(rec?.below !== undefined && { below: rec.below }),
        },
      ])
    },
  }
}

/**
 * densable `ex` `$.ui.ask`: question first, at most 4 options, pad Yes/No,
 * header defaults to Plugin (12 chars), host runs AskUserQuestion.
 */
async function engineUiAsk(
  plugin: string,
  environmentId: string,
  question: unknown,
  opts?: unknown,
): Promise<string> {
  if (typeof question !== 'string' || question.trim() === '') {
    throw new Error(`${plugin}: $.ui.ask takes the question first`)
  }
  const bag = Array.isArray(opts)
    ? { options: opts }
    : isEventRecord(opts)
      ? opts
      : {}
  const options: string[] = []
  if (Array.isArray(bag.options)) {
    for (let i = 0; i < bag.options.length; i += 1) {
      options.push(String(bag.options[i]))
    }
  }
  if (options.length > UI_ASK_MAX_OPTIONS) {
    throw new Error(
      `${plugin}: $.ui.ask takes at most ${UI_ASK_MAX_OPTIONS} options (got ${options.length})`,
    )
  }
  const filled =
    options.length >= UI_ASK_MIN_OPTIONS
      ? options
      : [
          ...options,
          ...UI_ASK_DEFAULTS.filter(label => !options.includes(label)).slice(
            0,
            UI_ASK_MIN_OPTIONS - options.length,
          ),
        ]
  const headerRaw = typeof bag.header === 'string' ? bag.header : 'Plugin'
  const header = headerRaw.slice(0, UI_ASK_HEADER_WIDTH)
  const raw = await hostOp(environmentId, 'ui.ask', [
    {
      tool: 'AskUserQuestion',
      questions: [
        {
          question,
          header,
          options: filled.map(label => ({ label, description: '' })),
          multiSelect: bag.multiSelect === true,
        },
      ],
    },
  ])
  const reply = isEventRecord(raw) ? raw : undefined
  const answers = isEventRecord(reply?.result)
    ? reply.result.answers
    : undefined
  const picked = isEventRecord(answers) ? answers[question] : undefined
  const restore = (value: string): string =>
    options.find(label => label === value) ?? value
  if (typeof picked === 'string') return restore(picked)
  if (Array.isArray(picked)) {
    return picked.map(value => restore(String(value))).join(', ')
  }
  const why = String(reply?.deny ?? reply?.text ?? '').slice(
    0,
    UI_ASK_NO_ANSWER_CAP,
  )
  throw new Error(
    `${plugin}: $.ui.ask: no answer (${why || 'the dialog was dismissed'})`,
  )
}

/**
 * densable `$` for one loaded module: `plugin` plus the core tables a
 * hook actually calls. `state` is in-process. `flag.value` reads
 * `FEATURE_<NAME>`. `ui` records what the hook asked to show. `session`
 * reads this process. Host ops go through the worker port, or
 * `handleHostOp` in the same thread.
 */
export function pluginEngine(
  mod: {
    name: string
    root?: string
  },
  environmentId = mod.name,
): Record<string, unknown> {
  const uiLog: unknown[] = []
  return {
    plugin: { name: mod.name, root: mod.root ?? '' },
    state: {
      async get(ref: unknown) {
        return hostOp(environmentId, 'state.get', [ref])
      },
      async set(
        ref: unknown,
        value: unknown,
        opts?: { ifVersion?: number; lasts?: 'transcript' },
      ) {
        return hostOp(
          environmentId,
          'state.set',
          opts !== undefined ? [ref, value, opts] : [ref, value],
        )
      },
    },
    flag: {
      value(name: unknown, fallback?: unknown) {
        if (typeof name !== 'string' || name === '') return fallback
        const raw = process.env[`FEATURE_${name}`]
        if (raw === undefined) return fallback
        return raw === '1' || raw === 'true'
      },
    },
    ui: {
      log(text: unknown, opts?: { to?: string }) {
        uiLog.push({
          type: 'log',
          text: String(text),
          to: opts?.to ?? 'transcript',
        })
        void hostOp(environmentId, 'ui.log', [
          { text: String(text), to: opts?.to ?? 'transcript' },
        ]).catch(() => {})
      },
      toast(
        text: unknown,
        opts?: {
          timeoutMs?: number
          place?: 'bar'
          key?: string
          priority?: 'low' | 'medium'
          isRemoval?: boolean
        },
      ) {
        uiLog.push({
          type: 'toast',
          text: String(text),
          timeoutMs: opts?.timeoutMs,
          ...(opts?.place !== undefined ? { place: opts.place } : {}),
          ...(opts?.key !== undefined ? { key: opts.key } : {}),
          ...(opts?.priority !== undefined ? { priority: opts.priority } : {}),
        })
        void hostOp(environmentId, 'ui.toast', [
          {
            text: String(text),
            ...(typeof opts?.timeoutMs === 'number'
              ? { timeoutMs: opts.timeoutMs }
              : {}),
            ...(opts?.place !== undefined ? { place: opts.place } : {}),
            ...(opts?.key !== undefined ? { key: opts.key } : {}),
            ...(opts?.priority !== undefined
              ? { priority: opts.priority }
              : {}),
            ...(opts?.isRemoval === true ? { isRemoval: true } : {}),
          },
        ]).catch(() => {})
      },
      notify(text: unknown, opts: Record<string, unknown> = {}) {
        return hostOp(environmentId, 'ui.notify', [
          {
            text,
            ...(opts?.title !== undefined && { title: opts.title }),
            ...(opts?.key !== undefined && { key: opts.key }),
            ...(opts?.delayMs !== undefined && { delayMs: opts.delayMs }),
            ...(opts?.at !== undefined && { at: opts.at }),
            ...(opts?.untilBack !== undefined && { untilBack: opts.untilBack }),
          },
        ])
      },
      cancelNotify(key: unknown) {
        return hostOp(environmentId, 'ui.cancelNotify', [{ key }])
      },
      status(text: unknown) {
        uiLog.push({
          type: 'status',
          text: text === undefined || text === null ? undefined : String(text),
        })
        void hostOp(environmentId, 'ui.status', [
          {
            text:
              text === undefined || text === null ? undefined : String(text),
          },
        ]).catch(() => {})
      },
      notice(toolUseId: unknown, text: unknown) {
        uiLog.push({
          type: 'notice',
          tool_use_id: toolUseId,
          text: String(text),
        })
        void hostOp(environmentId, 'ui.notice', [
          { tool_use_id: toolUseId, text: String(text) },
        ]).catch(() => {})
      },
      async ask(question: unknown, opts?: unknown) {
        return engineUiAsk(mod.name, environmentId, question, opts)
      },
      invalidate(event: unknown) {
        void hostOp(environmentId, 'ui.invalidate', [{ event }]).catch(() => {})
      },
      blit(input: unknown) {
        return hostOp(environmentId, 'ui.blit', [blitPayload(input)])
      },
      resolve(input: unknown) {
        const reason = uiRenderArgCheck(input)
        if (reason !== undefined) {
          return Promise.reject(
            new Error(`${mod.name}: $.ui.resolve ${reason}`),
          )
        }
        // In worker mode, resolve element constructors locally inside the worker
        // so functions never cross MessagePort (and press handles register in the
        // worker's pressHandlers table, invoked via PressMessage).
        if (fhState().hostOpPorts.has(environmentId) && isEventRecord(input)) {
          const surface = String(input.surface)
          const component = String(input.component)
          const stored = getResolvedAnswer(environmentId, surface, component)
          if (stored !== undefined) return Promise.resolve(stored)
          return runFunctionHookChain('ui.resolve', input, async () =>
            makeUiResolveTable(surface, mod.name),
          ).then(table => fillWithheldUiResolveTable(table, surface, mod.name))
        }
        return hostOp(environmentId, 'ui.resolve', [input])
      },
      render(input: unknown) {
        const rec = isEventRecord(input) ? input : {}
        return hostOp(environmentId, 'ui.render', [
          {
            component: rec.component,
            ...(rec.props !== undefined ? { props: rec.props } : {}),
            ...(rec.surface !== undefined ? { surface: rec.surface } : {}),
            ...(rec.requestId !== undefined
              ? { requestId: rec.requestId }
              : {}),
          },
        ])
      },
      open(input: unknown) {
        const rec = isEventRecord(input) ? input : {}
        return hostOp(environmentId, 'ui.open', [
          {
            id: rec.id,
            ...(rec.title !== undefined && { title: String(rec.title) }),
            ...(rec.focus !== undefined && { focus: rec.focus }),
            ...(rec.closeOnEscape !== undefined && {
              closeOnEscape: rec.closeOnEscape,
            }),
            ...(rec.holdToasts !== undefined && { holdToasts: rec.holdToasts }),
            ...(rec.rows !== undefined && { rows: rec.rows }),
            ...(rec.columns !== undefined && { columns: rec.columns }),
            ...(rec.placement !== undefined && { placement: rec.placement }),
            ...(rec.wait !== undefined && { wait: rec.wait }),
          },
        ])
      },
      close(input: unknown) {
        const rec = isEventRecord(input) ? input : {}
        return hostOp(environmentId, 'ui.close', [
          {
            id: rec.id,
            origin: { kind: 'plugin' },
            ...('value' in rec ? { value: rec.value } : {}),
          },
        ])
      },
      panes: () => hostOp(environmentId, 'ui.panes', [{}]),
      place: (input: unknown) =>
        hostOp(environmentId, 'ui.place', [
          { id: isEventRecord(input) ? input.id : undefined },
        ]),
      // densable 2.1.289: selection:()=>t("ui.selection",{})
      async selection() {
        const raw = await hostOp(environmentId, 'ui.selection', [{}])
        if (!raw || typeof raw !== 'object') return undefined
        return toUiSelection(
          raw as { text?: unknown; requestId?: unknown; instance_id?: unknown },
        )
      },
      scroll(input: unknown) {
        const rec = isEventRecord(input) ? input : {}
        return hostOp(environmentId, 'ui.scroll', [
          {
            to: rec.to,
            ...(rec.in !== undefined && { in: rec.in }),
            ...(rec.block !== undefined && { block: rec.block }),
          },
        ])
      },
      focus(input: unknown) {
        const rec = isEventRecord(input) ? input : {}
        return hostOp(environmentId, 'ui.focus', [
          { requestId: rec.requestId, key: rec.key },
        ])
      },
      copy(input: unknown) {
        const rec = isEventRecord(input) ? input : {}
        return hostOp(environmentId, 'ui.copy', [
          {
            text: rec.text,
            ...(rec.surface !== undefined && { surface: rec.surface }),
          },
        ])
      },
      browse(input: unknown) {
        const rec = isEventRecord(input) ? input : {}
        return hostOp(environmentId, 'ui.browse', [{ url: rec.url }])
      },
      view(input?: unknown) {
        return hostOp(environmentId, 'ui.view', [
          isEventRecord(input) ? { ...input } : {},
        ])
      },
    },
    theme: {
      set(attributes: unknown) {
        return hostOp(environmentId, 'theme.set', [attributes])
      },
      clear() {
        return hostOp(environmentId, 'theme.clear', [{}])
      },
    },
    session: {
      messages: (input?: unknown) => {
        const reason = sessionMessagesCheck(input)
        if (reason !== undefined) {
          return Promise.reject(
            new Error(`${mod.name}: $.session.messages ${reason}`),
          )
        }
        return hostOp(environmentId, 'session.messages', [
          sessionMessagesPayload(input),
        ])
      },
      cwd: () => hostOp(environmentId, 'session.cwd', [{}]),
      root: () => hostOp(environmentId, 'session.root', [{}]),
      model: () => hostOp(environmentId, 'session.model', [{}]),
      turns: () => hostOp(environmentId, 'session.turns', [{}]),
      id: () => hostOp(environmentId, 'session.id', [{}]),
      repo: () => hostOp(environmentId, 'session.repo', [{}]),
      surface: () => hostOp(environmentId, 'session.surface', [{}]),
      surfaces: () => hostOp(environmentId, 'session.surfaces', [{}]),
      authorize: () => hostOp(environmentId, 'session.authorize', [{}]),
      identity: () => hostOp(environmentId, 'session.identity', [{}]),
      usage: (input?: unknown) => {
        const rec = isEventRecord(input) ? input : undefined
        const extra = rec
          ? Object.keys(rec).filter(
              key => key !== 'breakdown' && key !== 'columns',
            )
          : []
        if (input !== undefined && (rec === undefined || extra.length > 0)) {
          return Promise.reject(
            new Error(
              `${mod.name}: $.session.usage takes { breakdown, columns } or nothing${extra.length > 0 ? ` (not ${extra.join(', ')})` : ''}`,
            ),
          )
        }
        return hostOp(environmentId, 'session.usage', [input ?? {}])
      },
      version: () => hostOp(environmentId, 'session.version', [{}]),
      send: (input: unknown) => {
        const reason = sessionSendCheck(input)
        if (reason !== undefined || !isEventRecord(input)) {
          return Promise.reject(
            new Error(`${mod.name}: $.session.send ${reason}`),
          )
        }
        return hostOp(environmentId, 'session.send', [
          sessionSendPayload(input),
        ])
      },
      info: () => hostOp(environmentId, 'session.info', [{}]),
      machine: () => hostOp(environmentId, 'session.machine', [{}]),
      redact: (text: unknown) =>
        hostOp(environmentId, 'session.redact', [{ text }]),
      awake: (isHeld: unknown) =>
        hostOp(environmentId, 'session.awake', [{ isHeld }]),
      append: (input: unknown) => {
        const rec = isEventRecord(input) ? input : {}
        return hostOp(environmentId, 'session.append', [rec])
      },
      load: (input?: unknown) => {
        const rec = isEventRecord(input) ? input : {}
        return hostOp(environmentId, 'session.load', [rec])
      },
      waitUntil: (work: unknown, opts?: unknown) => {
        // Official 2.1.334 (`ks` in chunk-w7692969.js, #189): reject function
        // arguments and bridge completion to the host via `ac.signal` so the
        // host's `drainSessionWaitUntil()` genuinely waits for worker-side work.
        const labelPrefix = `${mod.name}: $.session.waitUntil`
        if (typeof work === 'function') {
          throw new Error(`${labelPrefix} takes a promise, not a function`)
        }
        const payload: Record<string, unknown> =
          isEventRecord(opts) && 'label' in opts ? { label: opts.label } : {}
        const ac = new AbortController()
        void hostOpWithSignal(
          environmentId,
          'session.waitUntil',
          payload,
          ac.signal,
        ).catch(() => undefined)
        void Promise.resolve(work)
          .catch(() => undefined)
          .finally(() => {
            setImmediate(() => {
              ac.abort(new Error(`${labelPrefix} ended`))
            })
          })
        return undefined
      },
      compact: (input?: unknown) => {
        const instructions = isEventRecord(input)
          ? input.instructions
          : undefined
        if (
          input !== undefined &&
          (!isEventRecord(input) ||
            (instructions !== undefined && typeof instructions !== 'string'))
        ) {
          return Promise.reject(
            new Error(
              `${mod.name}: $.session.compact takes { instructions } (a string) or nothing`,
            ),
          )
        }
        return hostOp(
          environmentId,
          'session.compact',
          typeof instructions === 'string' ? [{ instructions }] : [{}],
        )
      },
    },
    audio: engineAudio(mod.name, environmentId, mod.root),
    prompt: Sg(mod.name, environmentId),
    turn: Gg(mod.name, environmentId),
    tool: engineTool(mod.name, environmentId),
    command: engineCommand(mod.name, environmentId),
    config: engineConfig(mod.name, environmentId),
    agent: engineAgent(mod.name, environmentId),
    fs: engineFs(environmentId),
    store: engineStore(mod.name, environmentId),
    clock: engineClock(mod.name, environmentId),
    http: {
      fetch: (url: unknown, init?: unknown) => {
        if (typeof url !== 'string' || url === '') {
          return Promise.reject(
            new Error(`${mod.name}: $.http.fetch takes a URL`),
          )
        }
        return hostOp(environmentId, 'http.fetch', [
          {
            url,
            ...(init === undefined
              ? {}
              : {
                  init: isEventRecord(init)
                    ? {
                        ...(init.method !== undefined && {
                          method: String(init.method),
                        }),
                        ...(init.headers !== undefined &&
                        isEventRecord(init.headers)
                          ? { headers: { ...init.headers } }
                          : {}),
                        ...(init.body !== undefined && {
                          body:
                            isEventRecord(init.body) &&
                            typeof init.body.base64 === 'string'
                              ? { base64: init.body.base64 }
                              : String(init.body),
                        }),
                        ...(init.auth !== undefined && {
                          auth: String(init.auth),
                        }),
                        ...(init.socketPath !== undefined && {
                          socketPath: String(init.socketPath),
                        }),
                        ...(typeof init.timeoutMs === 'number' && {
                          timeoutMs: init.timeoutMs,
                        }),
                        ...(init.redirect !== undefined && {
                          redirect: init.redirect,
                        }),
                      }
                    : init,
                }),
          },
        ])
      },
      stream: (url: unknown, init?: unknown) => {
        const normalizedInit = isEventRecord(init)
          ? {
              ...(init.method !== undefined && {
                method: String(init.method),
              }),
              ...(init.headers !== undefined && isEventRecord(init.headers)
                ? { headers: { ...init.headers } }
                : {}),
              ...(init.body !== undefined && {
                body:
                  isEventRecord(init.body) &&
                  typeof init.body.base64 === 'string'
                    ? { base64: init.body.base64 }
                    : String(init.body),
              }),
              ...(init.auth !== undefined && { auth: String(init.auth) }),
              ...(typeof init.timeoutMs === 'number' && {
                timeoutMs: init.timeoutMs,
              }),
              ...(init.redirect !== undefined && { redirect: init.redirect }),
            }
          : undefined
        return wrapHookStream(async function* () {
          if (typeof url !== 'string' || url === '') {
            throw new Error(`${mod.name}: $.http.stream takes a URL`)
          }
          const signal =
            isEventRecord(init) && isAbortSignal(init.signal)
              ? init.signal
              : undefined
          return yield* hostStreamOp<{ text: string }, unknown>(
            environmentId,
            'http.stream',
            [
              {
                url,
                ...(normalizedInit !== undefined
                  ? { init: normalizedInit }
                  : {}),
              },
            ],
            signal,
          )
        })
      },
    },
    process: {
      run: (argv: unknown, init?: unknown) =>
        hostOp(environmentId, 'process.run', [
          {
            argv: Array.isArray(argv) ? [...argv] : argv,
            ...(init === undefined
              ? {}
              : {
                  init: isEventRecord(init)
                    ? {
                        ...(init.cwd !== undefined && { cwd: init.cwd }),
                        ...(init.env !== undefined && { env: init.env }),
                        ...(init.stdin !== undefined && { stdin: init.stdin }),
                        ...(init.timeoutMs !== undefined && {
                          timeoutMs: init.timeoutMs,
                        }),
                        ...(init.terminal !== undefined && {
                          terminal: init.terminal,
                        }),
                        ...(init.sandbox !== undefined && {
                          sandbox: init.sandbox,
                        }),
                      }
                    : init,
                }),
          },
        ]),
      spawn: (input: unknown, options?: { signal?: AbortSignal }) => {
        const signal = isAbortSignal(options?.signal)
          ? options.signal
          : isEventRecord(input) && isAbortSignal(input.signal)
            ? input.signal
            : undefined
        const normalizedArgs = isEventRecord(input)
          ? [
              {
                argv: Array.isArray(input.argv) ? [...input.argv] : input.argv,
                ...(input.cwd !== undefined && { cwd: input.cwd }),
                ...(input.env !== undefined && {
                  env: isEventRecord(input.env) ? { ...input.env } : input.env,
                }),
                ...(input.input !== undefined && { input: input.input }),
                ...(input.terminal !== undefined && {
                  terminal: input.terminal,
                }),
                ...(input.sandbox !== undefined && { sandbox: input.sandbox }),
              },
            ]
          : [input]
        return wrapHookStream(() =>
          hostStreamOp<
            { stream: 'stdout' | 'stderr'; text: string },
            { code: number | null; signal: NodeJS.Signals | null }
          >(environmentId, 'process.spawn', normalizedArgs, signal),
        )
      },
      open: (input: unknown) => {
        const normalizedArgs = isEventRecord(input)
          ? [
              {
                argv: Array.isArray(input.argv) ? [...input.argv] : input.argv,
                ...(input.cwd !== undefined && { cwd: input.cwd }),
                ...(input.env !== undefined && {
                  env: isEventRecord(input.env) ? { ...input.env } : input.env,
                }),
                ...(input.input !== undefined && { input: input.input }),
                ...(input.terminal !== undefined && {
                  terminal: input.terminal,
                }),
                ...(input.sandbox !== undefined && { sandbox: input.sandbox }),
              },
            ]
          : [input]
        return hostOp(environmentId, 'process.open', normalizedArgs)
      },
      send: (input: unknown) => hostOp(environmentId, 'process.send', [input]),
      end: (input: unknown) => hostOp(environmentId, 'process.end', [input]),
      read: (input: unknown) => hostOp(environmentId, 'process.read', [input]),
      signal: (input: unknown) =>
        hostOp(environmentId, 'process.signal', [input]),
      close: (input: unknown) =>
        hostOp(environmentId, 'process.close', [input]),
      hookEnv: () => hostOp(environmentId, 'process.hookEnv', [{}]),
    },
    mcp: {
      call: (
        server: unknown,
        tool: unknown,
        callArgs: unknown = {},
        options?: unknown,
      ) => {
        if (options !== undefined && !isEventRecord(options)) {
          return Promise.reject(
            new Error(
              `${mod.name}: $.mcp.call options, when given, must be an object ({ asApp? })`,
            ),
          )
        }
        const asApp =
          isEventRecord(options) && options.asApp !== undefined
            ? options.asApp
            : undefined
        return hostOp(environmentId, 'mcp.call', [
          {
            server,
            tool,
            args: callArgs,
            ...(asApp !== undefined ? { asApp } : {}),
          },
        ])
      },
      connect: (server: unknown) =>
        typeof server === 'string' && server.trim() !== ''
          ? hostOp(environmentId, 'mcp.connect', [{ server }])
          : Promise.reject(
              new Error(
                `${mod.name}: $.mcp.connect takes a server name (a non-empty string)`,
              ),
            ),
    },
    telemetry: {
      log: (entry: unknown) => {
        if (!isEventRecord(entry)) {
          return Promise.reject(
            new Error(
              `${mod.name}: $.telemetry.log takes an entry ({ to?, event, props? } or a collector record)`,
            ),
          )
        }
        const picked: Record<string, unknown> = {}
        for (const key of [
          'to',
          'event',
          'props',
          'attributes',
          'loggedAt',
          'span',
        ]) {
          if (entry[key] !== undefined) picked[key] = entry[key]
        }
        return hostOp(environmentId, 'telemetry.log', [picked])
      },
      mark: (entry: unknown) => {
        if (!isEventRecord(entry)) {
          return Promise.reject(
            new Error(
              `${mod.name}: $.telemetry.mark takes an entry ({ feature, kind, reason?, props? })`,
            ),
          )
        }
        const picked: Record<string, unknown> = {}
        for (const key of ['feature', 'kind', 'reason', 'props']) {
          if (entry[key] !== undefined) picked[key] = entry[key]
        }
        return hostOp(environmentId, 'telemetry.mark', [picked])
      },
    },
    model: {
      complete: async (input: unknown, options?: { signal?: AbortSignal }) => {
        const signal = options?.signal
        if (signal?.aborted === true) {
          return {
            isAnswered: false,
            reason: 'aborted',
            usage: { ...EMPTY_MODEL_USAGE },
          }
        }
        const normalized = isEventRecord(input)
          ? normalizeModelCompleteInput(input)
          : input
        try {
          return await (isEventRecord(normalized)
            ? hostOpWithSignal(
                environmentId,
                'model.complete',
                normalized,
                signal,
              )
            : hostOp(environmentId, 'model.complete', [normalized]))
        } catch (err) {
          if ((signal as AbortSignal | undefined)?.aborted === true) {
            return {
              isAnswered: false,
              reason: 'aborted',
              usage: { ...EMPTY_MODEL_USAGE },
            }
          }
          throw err
        }
      },
      stream: (input: unknown, options?: { signal?: AbortSignal }) => {
        const signal = options?.signal
        const normalized = isEventRecord(input)
          ? normalizeModelCompleteInput(input)
          : input
        return wrapHookStream(async function* () {
          if (signal?.aborted === true) {
            return {
              isAnswered: false,
              reason: 'aborted',
              usage: { ...EMPTY_MODEL_USAGE },
            }
          }
          return yield* hostStreamOp<{ text: string }, unknown>(
            environmentId,
            'model.stream',
            [normalized],
            signal,
          )
        })
      },
      fork: (input: unknown) => hostOp(environmentId, 'model.fork', [input]),
      classify: (text: unknown, labels: unknown, options?: unknown) =>
        hostOp(environmentId, 'model.classify', [{ text, labels, options }]),
    },
    settings: engineSettings(mod.name, environmentId),
    env: hostTable('env', ['get', 'set'], environmentId),
    vcs: engineVcs(environmentId),
    wasm: engineWasm(mod.name, environmentId),
    decision: engineDecision(environmentId),
    feedback: engineFeedback(environmentId),
    uiLog,
  }
}

/**
 * Official 2.1.334 (`I8` in chunk-w7692969.js): wrap an AsyncGenerator into a
 * `HookStream<TChunk, TResult>` exposing an enumerable `.result` promise that
 * resolves with the generator's final return value (or rejects if the stream
 * throws or is closed before returning its result).
 */
export function wrapHookStream<TChunk, TResult>(
  source:
    | AsyncGenerator<TChunk, TResult, unknown>
    | (() => AsyncGenerator<TChunk, TResult, unknown>),
): AsyncGenerator<TChunk, TResult, unknown> & {
  readonly result: Promise<TResult>
} {
  const deferred = Promise.withResolvers<TResult>()
  deferred.promise.catch(() => {})
  let settled = false
  async function* wrapped(): AsyncGenerator<TChunk, TResult, unknown> {
    const iter = typeof source === 'function' ? source() : source
    try {
      const value = yield* iter
      settled = true
      deferred.resolve(value)
      return value
    } catch (err) {
      settled = true
      deferred.reject(err)
      throw err
    } finally {
      if (!settled) {
        deferred.reject(new Error('the stream was closed before its result'))
      }
    }
  }
  return Object.defineProperty(wrapped(), 'result', {
    value: deferred.promise,
    enumerable: true,
  }) as AsyncGenerator<TChunk, TResult, unknown> & {
    readonly result: Promise<TResult>
  }
}

/**
 * Send a host op that may carry an AbortSignal. In same-thread mode the
 * AbortSignal is passed directly; in worker mode it is bridged over the
 * MessagePort via a structured-cloneable `abortId` + `op_abort` frame so
 * `postMessage` never throws `DataCloneError`.
 */
function hostOpWithSignal(
  environmentId: string,
  op: string,
  payload: Record<string, unknown>,
  signal: unknown,
): Promise<unknown> {
  const validSignal = isAbortSignal(signal) ? signal : undefined
  const port = fhState().hostOpPorts.get(environmentId)
  if (!port) {
    return handleHostOp(
      op,
      [
        {
          ...payload,
          ...(validSignal !== undefined && { signal: validSignal }),
        },
      ],
      environmentId,
    )
  }
  if (validSignal === undefined) {
    return hostOp(environmentId, op, [payload])
  }
  const abortId = randomUUID()
  const sendAbort = () => {
    port.postMessage({ type: 'op_abort', abortId })
  }
  if (validSignal.aborted) {
    return Promise.reject(new Error(`${op} aborted`))
  }
  validSignal.addEventListener('abort', sendAbort, { once: true })
  return hostOp(environmentId, op, [{ ...payload, abortId }]).finally(() => {
    validSignal.removeEventListener('abort', sendAbort)
  })
}

/** densable hostOps: `$` methods that are not local go through the environment port. */
function hostOp(
  environmentId: string,
  op: string,
  args: unknown[],
): Promise<unknown> {
  const port = fhState().hostOpPorts.get(environmentId)
  if (!port) return handleHostOp(op, args, environmentId)
  const opId = ++fhState().hostOpCounter
  const activeOrigin = activeHookOriginAls.getStore()
  const activeFrame = activeOrigin?.at(-1)
  const registration =
    activeFrame !== undefined &&
    typeof activeFrame !== 'string' &&
    activeFrame.plugin === environmentId
      ? activeFrame.registration
      : undefined
  const activeServing = activeHookServingAls.getStore()
  const cloneableServing =
    activeServing !== undefined
      ? {
          ...(activeServing.cwd !== undefined && { cwd: activeServing.cwd }),
          ...(activeServing.turnHeld !== undefined && {
            turnHeld: activeServing.turnHeld,
          }),
          ...(activeServing.listedMedia !== undefined && {
            listedMedia: [...activeServing.listedMedia],
          }),
          ...(activeServing.isPersonInitiated !== undefined && {
            isPersonInitiated: activeServing.isPersonInitiated,
          }),
          ...(typeof activeServing.isDispatching === 'function' && {
            isDispatchingValue: activeServing.isDispatching(),
          }),
        }
      : undefined
  return new Promise((resolve, reject) => {
    fhState().pendingHostOps.set(opId, { resolve, reject })
    port.postMessage({
      type: 'op',
      opId,
      op,
      args,
      ...(registration !== undefined && { registration }),
      ...(activeOrigin !== undefined &&
        activeOrigin.length > 0 && { hookOrigin: activeOrigin }),
      ...(cloneableServing !== undefined && { serving: cloneableServing }),
    })
  })
}

/**
 * Official 2.1.334 (`ee` in hooks-worker.js, #170, #187): pull streaming host
 * ops (`http.stream`, `model.stream`, `process.spawn`) chunk-by-chunk via
 * `op_pull` / `op_close` / `op_abort` so an AsyncGenerator is never cloned
 * across MessagePort.
 */
async function* hostStreamOp<TChunk = unknown, TReturn = unknown>(
  environmentId: string,
  op: string,
  args: unknown[],
  signal?: AbortSignal,
): AsyncGenerator<TChunk, TReturn, unknown> {
  const port = fhState().hostOpPorts.get(environmentId)
  if (!port) {
    const firstArg =
      signal !== undefined && args.length > 0 && isEventRecord(args[0])
        ? [{ ...args[0], signal }, ...args.slice(1)]
        : args
    const gen = (await handleHostOp(
      op,
      firstArg,
      environmentId,
    )) as AsyncGenerator<TChunk, TReturn, unknown>
    return yield* gen
  }
  const opId = ++fhState().hostOpCounter
  const activeOrigin = activeHookOriginAls.getStore()
  const activeFrame = activeOrigin?.at(-1)
  const registration =
    activeFrame !== undefined &&
    typeof activeFrame !== 'string' &&
    activeFrame.plugin === environmentId
      ? activeFrame.registration
      : undefined
  const activeServing = activeHookServingAls.getStore()
  const cloneableServing =
    activeServing !== undefined
      ? {
          ...(activeServing.cwd !== undefined && { cwd: activeServing.cwd }),
          ...(activeServing.turnHeld !== undefined && {
            turnHeld: activeServing.turnHeld,
          }),
          ...(activeServing.listedMedia !== undefined && {
            listedMedia: [...activeServing.listedMedia],
          }),
          ...(activeServing.isPersonInitiated !== undefined && {
            isPersonInitiated: activeServing.isPersonInitiated,
          }),
          ...(typeof activeServing.isDispatching === 'function' && {
            isDispatchingValue: activeServing.isDispatching(),
          }),
        }
      : undefined
  const openMeta = {
    op,
    args,
    ...(registration !== undefined && { registration }),
    ...(activeOrigin !== undefined &&
      activeOrigin.length > 0 && { hookOrigin: activeOrigin }),
    ...(cloneableServing !== undefined && { serving: cloneableServing }),
  }
  let opened = false
  let finished = false
  const pullOnce = (): Promise<{ done: boolean; value: unknown }> => {
    if (fhState().hostOpPorts.get(environmentId) !== port) {
      return Promise.reject(
        new Error(`${op}: the plugin's environment is unloaded`),
      )
    }
    return new Promise<{ done: boolean; value: unknown }>((resolve, reject) => {
      const onAbort = () => {
        port.postMessage({
          type: 'op_abort',
          opId,
          reason:
            signal?.reason instanceof Error
              ? signal.reason.message
              : String(signal?.reason ?? `${op} aborted`),
        })
      }
      fhState().pendingHostOps.set(opId, {
        resolve: val => {
          signal?.removeEventListener('abort', onAbort)
          const step = isEventRecord(val)
            ? { done: val.done === true, value: val.value }
            : { done: true, value: val }
          resolve(step)
        },
        reject: err => {
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        },
      })
      try {
        port.postMessage({
          type: 'op_pull',
          opId,
          ...(!opened ? { open: openMeta } : {}),
        })
        opened = true
      } catch (err) {
        fhState().pendingHostOps.delete(opId)
        signal?.removeEventListener('abort', onAbort)
        reject(
          new Error(
            `${op}: arguments are not plain data: ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        )
        return
      }
      if (signal?.aborted) {
        onAbort()
      } else {
        signal?.addEventListener('abort', onAbort, { once: true })
      }
    })
  }
  try {
    while (true) {
      let step: { done: boolean; value: unknown }
      try {
        step = await pullOnce()
      } catch (err) {
        finished = true
        throw err
      }
      if (step.done) {
        finished = true
        return step.value as TReturn
      }
      yield step.value as TChunk
    }
  } finally {
    if (
      opened &&
      !finished &&
      fhState().hostOpPorts.get(environmentId) === port
    ) {
      port.postMessage({ type: 'op_close', opId })
    }
  }
}

/** A namespace whose methods record the call, then go through the host port. */
function hostTable(
  namespace: string,
  methods: readonly string[],
  environmentId?: string,
): Record<string, (...args: unknown[]) => Promise<unknown>> {
  const table: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
  for (const method of methods) {
    table[method] = async (...args: unknown[]) => {
      if (environmentId)
        return hostOp(environmentId, `${namespace}.${method}`, args)
      fhState().pluginHostCalls.push({ namespace, method, args })
      return handleHostOp(`${namespace}.${method}`, args)
    }
  }
  return table
}

const suppressedInterfaceMeta = new WeakMap<
  object,
  { noun: string; by: string }
>()

export function getSuppressedInterfaceMeta(
  value: unknown,
): { noun: string; by: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  return suppressedInterfaceMeta.get(value)
}

/**
 * densable `Ct` — suppressed noun is a Proxy: any method rejects with Jxr.
 */
function suppressedInterface(
  noun: string,
  by: string,
): Record<string, unknown> {
  const empty = Object.freeze(Object.create(null)) as Record<string, unknown>
  const proxy = new Proxy(empty, {
    get(_target, prop) {
      if (typeof prop !== 'string' || SUPPRESSED_PROXY_SKIP.has(prop)) {
        return undefined
      }
      return async () => {
        throw new Error(suppressedRemovedMessage(`${noun}.${prop}`, by))
      }
    },
  })
  suppressedInterfaceMeta.set(proxy, { noun, by })
  return proxy
}

export function finalizeOwnedTable(
  environmentId: string,
  table: unknown,
  suppressed?: unknown,
): void {
  if (fhState().finalizedEnvironments.has(environmentId)) {
    throw new Error(`${environmentId}: $ is already built`)
  }
  const identity = new Set(
    Object.keys(fhState().ownedTables.get(environmentId) ?? {}),
  )
  const next: Record<string, Record<string, unknown>> = {
    ...(fhState().ownedTables.get(environmentId) ?? {}),
  }
  if (isEventRecord(table)) {
    const incomingRank = moduleTierRank(environmentId)
    for (const [name, methods] of Object.entries(table)) {
      if (!isEventRecord(methods)) continue
      for (const [otherEnvId, otherTable] of fhState().ownedTables.entries()) {
        if (otherEnvId === environmentId) continue
        if (!Object.hasOwn(otherTable, name)) continue
        const otherRank = moduleTierRank(otherEnvId)
        if (incomingRank > otherRank) {
          logForDebugging(
            `$.${name}: ${environmentId} (higher tier) replaces conflicting user mod ${otherEnvId}`,
          )
          runtimeBridge.unloadModule(otherEnvId)
        } else {
          logForDebugging(
            `$.${name}: ${environmentId} conflicts with ${otherEnvId}; unloading ${environmentId}`,
          )
          runtimeBridge.unloadModule(environmentId)
          throw new Error(
            `${environmentId}: $.${name} is already provided by ${otherEnvId}`,
          )
        }
      }
      next[name] = { ...methods }
    }
  }
  if (isEventRecord(suppressed)) {
    for (const [name, reason] of Object.entries(suppressed)) {
      if (name === '*') continue
      if (Object.hasOwn((table as object) ?? {}, name)) continue
      if (identity.has(name)) continue
      const by =
        typeof reason === 'string'
          ? reason
          : isEventRecord(reason) && typeof reason.by === 'string'
            ? reason.by
            : String(reason)
      next[name] = suppressedInterface(name, by)
    }
  }
  for (const methods of Object.values(next)) Object.freeze(methods)
  fhState().ownedTables.set(environmentId, Object.freeze(next))
  fhState().finalizedEnvironments.add(environmentId)
}

const openCallStreams = new Map<
  number,
  {
    environmentId: string
    iter: AsyncIterator<unknown>
    ac: AbortController
  }
>()

/**
 * Abort, close, and remove all open streaming interface calls belonging to
 * `environmentId` when that plugin unloads.
 */
export function closeCallStreamsForEnvironment(environmentId: string): void {
  for (const [streamId, entry] of openCallStreams) {
    if (entry.environmentId !== environmentId) continue
    openCallStreams.delete(streamId)
    entry.ac.abort(new Error('environment unloaded'))
    if (typeof entry.iter.return === 'function') {
      void Promise.resolve(entry.iter.return(undefined)).catch(() => undefined)
    }
  }
}

/** Test-only helper to inspect currently tracked streaming call count. */
export function getOpenCallStreamCountForTests(): number {
  return openCallStreams.size
}

export async function callPluginInterface(
  environmentId: string,
  call: { name: string; method: string },
  args: unknown[] = [],
  callers: unknown[] = [],
  hookOrigin?: readonly HookOriginEntry[],
  options?: {
    signal?: AbortSignal
    agentId?: string
    tool_use_id?: string
    stream?: number
    provided?: unknown
  },
): Promise<unknown> {
  if (fhState().workerReplacementPromise !== undefined) {
    await waitForWorkerReplacement('interface.call')
  }
  // Official 2.1.334 (#195): streaming noun `async function*` over worker IPC.
  // Positive `stream` opens/pulls next `{ done, value }`; negative `-stream` closes it.
  if (typeof options?.stream === 'number') {
    const streamId = options.stream
    if (streamId < 0) {
      const key = Math.abs(streamId)
      const entry = openCallStreams.get(key)
      openCallStreams.delete(key)
      if (entry) {
        entry.ac.abort(new Error('stream closed'))
        if (typeof entry.iter.return === 'function') {
          await Promise.resolve(entry.iter.return(undefined)).catch(
            () => undefined,
          )
        }
      }
      return { done: true, value: undefined }
    }
    const existing = openCallStreams.get(streamId)
    if (existing) {
      const pullSignal = options?.signal
      if (pullSignal?.aborted) {
        const reason = pullSignal.reason ?? new Error('stream aborted')
        openCallStreams.delete(streamId)
        existing.ac.abort(reason)
        if (typeof existing.iter.return === 'function') {
          void Promise.resolve(existing.iter.return(undefined)).catch(
            () => undefined,
          )
        }
        throw reason instanceof Error ? reason : new Error(String(reason))
      }
      const onPullAbort = () => {
        existing.ac.abort(pullSignal?.reason ?? new Error('stream aborted'))
      }
      pullSignal?.addEventListener('abort', onPullAbort, { once: true })
      try {
        const step = await existing.iter.next()
        if (step.done === true) {
          openCallStreams.delete(streamId)
        }
        return { done: step.done === true, value: step.value }
      } catch (err) {
        openCallStreams.delete(streamId)
        existing.ac.abort(err instanceof Error ? err : new Error(String(err)))
        if (typeof existing.iter.return === 'function') {
          void Promise.resolve(existing.iter.return(undefined)).catch(
            () => undefined,
          )
        }
        throw err
      } finally {
        pullSignal?.removeEventListener('abort', onPullAbort)
      }
    }
  }
  const resolvedOrigin = hookOrigin ?? activeHookOriginAls.getStore()
  const resolvedServing = activeHookServingAls.getStore()
  const invoke = async (): Promise<unknown> => {
    const clonedArgs = args.map(cloneIn)
    fhState().lastInterfaceCallers = [...callers]
    fhState().interfaceCallerStack.push(fhState().lastInterfaceCallers)
    try {
      const own = fhState().ownedTables.get(environmentId)
      const table = own?.[call.name]
      const method = table?.[call.method]
      if (typeof method === 'function') {
        const streamAc =
          typeof options?.stream === 'number' && options.stream > 0
            ? new AbortController()
            : undefined
        const openSignal = options?.signal
        const onOpenAbort =
          streamAc && openSignal
            ? () => streamAc.abort(openSignal.reason)
            : undefined
        if (streamAc && openSignal) {
          if (openSignal.aborted) streamAc.abort(openSignal.reason)
          else if (onOpenAbort) {
            openSignal.addEventListener('abort', onOpenAbort, { once: true })
          }
        }
        try {
          // Official 2.1.333 (#195): streaming noun methods (`async function*`)
          // and second parameter with no default receives `{ signal }`.
          const invokeArgs =
            method.length >= 2 && clonedArgs.length < 2
              ? [
                  clonedArgs[0],
                  {
                    signal:
                      streamAc?.signal ??
                      options?.signal ??
                      new AbortController().signal,
                  },
                ]
              : clonedArgs
          const out = method(...invokeArgs)
          if (
            out !== null &&
            typeof out === 'object' &&
            Symbol.asyncIterator in (out as object)
          ) {
            if (typeof options?.stream === 'number' && options.stream > 0) {
              const iter = (out as AsyncIterable<unknown>)[
                Symbol.asyncIterator
              ]()
              const ac = streamAc ?? new AbortController()
              openCallStreams.set(options.stream, {
                environmentId,
                iter,
                ac,
              })
              try {
                const step = await iter.next()
                if (step.done === true) {
                  openCallStreams.delete(options.stream)
                }
                return { done: step.done === true, value: step.value }
              } catch (err) {
                openCallStreams.delete(options.stream)
                ac.abort(err instanceof Error ? err : new Error(String(err)))
                if (typeof iter.return === 'function') {
                  void Promise.resolve(iter.return(undefined)).catch(
                    () => undefined,
                  )
                }
                throw err
              }
            }
            return out
          }
          const resolved = await out
          if (typeof options?.stream === 'number' && options.stream > 0) {
            return { done: true, value: resolved }
          }
          return resolved
        } finally {
          if (openSignal && onOpenAbort) {
            openSignal.removeEventListener('abort', onOpenAbort)
          }
        }
      }
      const engine = pluginEngine({ name: environmentId }, environmentId)
      const ns = engine[call.name]
      if (!isEventRecord(ns)) {
        throw new Error(
          `${environmentId} provides no interface named ${call.name}`,
        )
      }
      const fn = ns[call.method]
      if (typeof fn !== 'function') {
        throw new Error(
          `$.${call.name} (${environmentId}) has no method ${call.method}`,
        )
      }
      const resolved = await fn(...clonedArgs)
      if (typeof options?.stream === 'number' && options.stream > 0) {
        return { done: true, value: resolved }
      }
      return resolved
    } finally {
      fhState().interfaceCallerStack.pop()
    }
  }
  const runWithOrigin = () =>
    resolvedOrigin !== undefined
      ? activeHookOriginAls.run(resolvedOrigin, invoke)
      : invoke()
  return resolvedServing !== undefined
    ? activeHookServingAls.run(resolvedServing, runWithOrigin)
    : runWithOrigin()
}

function deepFrozen(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value
  }
  for (const member of Object.values(value as Record<string, unknown>)) {
    deepFrozen(member)
  }
  return Object.freeze(value)
}

function frozenRef(ref: StateAtomRef, id = ref.id): StateAtomRef {
  const { plugin, key } = ref
  return Object.freeze(
    Object.assign(
      Object.create(null),
      id === undefined ? { plugin, key } : { plugin, key, id },
    ),
  ) as StateAtomRef
}

function hasBrand(source: unknown, brand: symbol): boolean {
  return (
    typeof source === 'object' &&
    source !== null &&
    (source as Record<symbol, unknown>)[brand] !== undefined
  )
}

function isAtom(source: unknown): source is FrozenAtom {
  return hasBrand(source, ATOM_BRAND)
}

function isDerived(source: unknown): source is FrozenDerived {
  return hasBrand(source, DERIVED_BRAND)
}

function atomValueOf(atom: FrozenAtom, stored: unknown): unknown {
  if (atom.shape === undefined) {
    return stored === undefined ? atom.initial : stored
  }
  const kept = isEventRecord(stored) ? stored : undefined
  const isSameShape = kept?.shape === atom.shape && kept.value !== undefined
  return isSameShape ? kept.value : atom.initial
}

function storedValueOf(atom: FrozenAtom, value: unknown): unknown {
  return atom.shape === undefined ? value : { shape: atom.shape, value }
}

type StateAccessor = {
  get?: (ref: unknown) => Promise<unknown>
  set?: (ref: unknown, value: unknown, opts?: unknown) => Promise<unknown>
}

async function readStateViaEngine(
  $: { state?: unknown } | undefined,
  ref: StateAtomRef,
  toVmArg?: (v: unknown) => unknown,
): Promise<{ value?: unknown; version?: number }> {
  const stateObj = isEventRecord($?.state)
    ? ($?.state as StateAccessor)
    : undefined
  const held =
    typeof stateObj?.get === 'function'
      ? await stateObj.get(toVmArg ? toVmArg(ref) : ref)
      : await handleHostOp('state.get', [ref])
  return (isEventRecord(held) ? held : {}) as {
    value?: unknown
    version?: number
  }
}

async function writeStateViaEngine(
  $: { state?: unknown } | undefined,
  ref: StateAtomRef,
  value: unknown,
  opts: { ifVersion: number },
  ownerPlugin?: string,
  toVmArg?: (v: unknown) => unknown,
): Promise<unknown> {
  const stateObj = isEventRecord($?.state)
    ? ($?.state as StateAccessor)
    : undefined
  if (typeof stateObj?.set === 'function') {
    return stateObj.set(
      toVmArg ? toVmArg(ref) : ref,
      toVmArg ? toVmArg(value) : value,
      toVmArg ? toVmArg(opts) : opts,
    )
  }
  return handleHostOp('state.set', [ref, value, opts], ownerPlugin)
}

async function peekState(
  $: { state?: unknown } | undefined,
  source: unknown,
  toVmArg?: (v: unknown) => unknown,
): Promise<{ value: unknown; versions: number[] }> {
  if (isAtom(source)) {
    // densable peek goes through $.state.get (Gpr missing → version 0)
    const held = await readStateViaEngine($, source.ref, toVmArg)
    return {
      value: atomValueOf(source, held.value),
      versions: [held.version ?? 0],
    }
  }
  if (!isDerived(source)) {
    const ref = readStateRef(source, 'get')
    const held = await readStateViaEngine($, ref, toVmArg)
    return { value: held.value, versions: [held.version ?? 0] }
  }
  const sourceList = source.sources
  const partPromises: Array<Promise<{ value: unknown; versions: number[] }>> =
    []
  for (let i = 0; i < sourceList.length; i += 1) {
    partPromises.push(peekState($, sourceList[i], toVmArg))
  }
  const parts = await Promise.all(partPromises)
  const versions: number[] = []
  const values: unknown[] = []
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!
    for (let j = 0; j < part.versions.length; j += 1) {
      versions.push(part.versions[j]!)
    }
    values.push(toVmArg ? toVmArg(part.value) : part.value)
  }
  const key = versions.join(',')
  const memo = source.memo
  if (memo.versions !== key) {
    memo.value = source.compute(...values)
    memo.versions = key
  }
  return { value: memo.value, versions }
}

/**
 * Create the `claude-code` virtual module exports. When a VM `context` is
 * provided, wrap every exported function inside the VM realm so plugin code
 * cannot escape through `fn.constructor` (host Function) or host Error objects.
 */
export function createClaudeCodeExports(
  context?: Context,
  pluginName?: string,
): Record<string, unknown> {
  const hostAtom = (
    ref: StateAtomRef,
    initial: unknown,
    options?: { shape?: unknown },
  ): FrozenAtom =>
    Object.freeze(
      Object.assign(Object.create(null), {
        [ATOM_BRAND]: true,
        ref: frozenRef(ref),
        initial: deepFrozen(initial),
        ...(options?.shape !== undefined && { shape: options.shape }),
      }),
    ) as FrozenAtom
  const hostDerive = (
    sources: unknown[],
    compute: (...values: unknown[]) => unknown,
    freezeArray: (arr: unknown[]) => readonly unknown[] = arr =>
      Object.freeze(arr),
  ): FrozenDerived => {
    if (!Array.isArray(sources)) {
      throw new TypeError('derive takes an array of sources')
    }
    const memo: DerivedMemo = Object.create(null) as DerivedMemo
    const mapped: unknown[] = []
    for (let i = 0; i < sources.length; i += 1) {
      const one = sources[i]
      const isMade = isAtom(one) || isDerived(one)
      mapped.push(isMade ? one : frozenRef(readStateRef(one, 'get')))
    }
    return Object.freeze(
      Object.assign(Object.create(null), {
        [DERIVED_BRAND]: memo,
        memo,
        sources: freezeArray(mapped),
        compute,
      }),
    ) as unknown as FrozenDerived
  }
  const hostMemberOf = (family: unknown, event: { requestId: string }) =>
    isAtom(family)
      ? (Object.freeze(
          Object.assign(Object.create(null), {
            ...family,
            [ATOM_BRAND]: true,
            ref: frozenRef(family.ref, event.requestId),
          }),
        ) as FrozenAtom)
      : frozenRef(readStateRef(family, 'get'), event.requestId)
  const hostRead = async (
    $: { state?: unknown },
    source: unknown,
    toVmArg?: (v: unknown) => unknown,
  ) => (await peekState($, source, toVmArg)).value
  const hostUpdate = async (
    $: { state?: unknown },
    target: unknown,
    change: (current: unknown) => unknown,
    toVmArg?: (v: unknown) => unknown,
  ) => {
    const ref = isAtom(target) ? target.ref : readStateRef(target, 'set')
    for (let tries = 0; tries < UPDATE_TRIES_MAX; tries += 1) {
      const held = await readStateViaEngine($, ref, toVmArg)
      const current = isAtom(target)
        ? atomValueOf(target, held.value)
        : held.value
      const next = change(toVmArg ? toVmArg(current) : current)
      const stored = isAtom(target) ? storedValueOf(target, next) : next
      const wrote = await writeStateViaEngine(
        $,
        ref,
        stored,
        { ifVersion: held.version ?? 0 },
        pluginName,
        toVmArg,
      )
      if (isEventRecord(wrote) && wrote.isSet === true) return next
    }
    throw new Error(
      'update: the value was written by another every time it was read, up to the bound on tries; nothing was written',
    )
  }

  if (!context) {
    return {
      atom: hostAtom,
      derive: hostDerive,
      memberOf: hostMemberOf,
      read: ($: { state?: unknown }, source: unknown) => hostRead($, source),
      update: (
        $: { state?: unknown },
        target: unknown,
        change: (current: unknown) => unknown,
      ) => hostUpdate($, target, change),
    }
  }

  // Wrap functions inside the VM realm so `.constructor` is the isolate's
  // Function (constrained by `codeGeneration: { strings: false }`) and thrown
  // errors are converted into VM-realm Error instances.
  const wrap = vm.runInContext(
    `((hAtom, hDerive, hMemberOf, hRead, hUpdate) => {
      const _Error = Error
      const _Object = Object
      const _Array = Array
      const _Function = Function
      const _Promise = Promise
      const _WeakMap = WeakMap
      const wrapErr = err => new _Error(err && err.message ? String(err.message) : String(err))
      const toVmValue = (v, seen = new _WeakMap(), depth = 0) => {
        if (depth > 32) return undefined
        if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return v
        if (typeof v === 'function') return v instanceof _Function ? v : undefined
        if (seen.has(v)) return seen.get(v)
        if (_Array.isArray(v)) {
          if (v instanceof _Array) return v
          const out = []
          seen.set(v, out)
          for (let i = 0; i < v.length; i += 1) out.push(toVmValue(v[i], seen, depth + 1))
          return out
        }
        const proto = _Object.getPrototypeOf(v)
        if (v instanceof _Object) return v
        const out = proto === null ? _Object.create(null) : {}
        seen.set(v, out)
        const keys = _Object.keys(v)
        for (let i = 0; i < keys.length; i += 1) {
          const k = keys[i]
          const desc = _Object.getOwnPropertyDescriptor(v, k)
          if (!desc || typeof desc.get === 'function' || typeof desc.set === 'function') continue
          out[k] = toVmValue(desc.value, seen, depth + 1)
        }
        if (proto === null) {
          const syms = _Object.getOwnPropertySymbols(v)
          for (let i = 0; i < syms.length; i += 1) {
            const s = syms[i]
            const desc = _Object.getOwnPropertyDescriptor(v, s)
            if (!desc || !desc.enumerable || typeof desc.get === 'function' || typeof desc.set === 'function') continue
            out[s] = toVmValue(desc.value, seen, depth + 1)
          }
        }
        if (_Object.isFrozen(v)) _Object.freeze(out)
        return out
      }
      const makeVmFrozenArray = arr => {
        const out = []
        for (let i = 0; i < arr.length; i += 1) out.push(toVmValue(arr[i]))
        return _Object.freeze(out)
      }
      const atom = (...args) => { try { return toVmValue(hAtom(...args)) } catch (e) { throw wrapErr(e) } }
      const derive = (...args) => { try { return toVmValue(hDerive(args[0], args[1], makeVmFrozenArray)) } catch (e) { throw wrapErr(e) } }
      const memberOf = (...args) => { try { return toVmValue(hMemberOf(...args)) } catch (e) { throw wrapErr(e) } }
      const read = (...args) => _Promise.resolve().then(() => hRead(args[0], args[1], v => toVmValue(v))).then(v => toVmValue(v)).catch(e => { throw wrapErr(e) })
      const update = (...args) => _Promise.resolve().then(() => hUpdate(args[0], args[1], args[2], v => toVmValue(v))).then(v => toVmValue(v)).catch(e => { throw wrapErr(e) })
      return _Object.freeze({ __proto__: null, atom: _Object.freeze(atom), derive: _Object.freeze(derive), memberOf: _Object.freeze(memberOf), read: _Object.freeze(read), update: _Object.freeze(update) })
    })`,
    context,
  ) as (...fns: unknown[]) => Record<string, unknown>

  return wrap(hostAtom, hostDerive, hostMemberOf, hostRead, hostUpdate)
}

export function claudeCodeModule(
  context: Context,
  pluginName?: string,
): SyntheticModule {
  const exportsObj = createClaudeCodeExports(context, pluginName)
  const module = new vm.SyntheticModule(
    [...CLAUDE_CODE_EXPORTS],
    function () {
      for (const name of CLAUDE_CODE_EXPORTS) {
        module.setExport(name, exportsObj[name])
      }
    },
    { identifier: 'claude-code', context },
  )
  return module
}

runtimeBridge.buildPluginEngine = pluginEngine
runtimeBridge.callPluginInterface = callPluginInterface

/**
 * Code Mode persistent VM session lifecycle, per-root-session state slot,
 * per-turn step budget accounting, sandbox global initialization, and
 * conversation/subagent teardown.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { readFile as readFileAsync } from 'node:fs/promises'
import { types as utilTypes } from 'node:util'
import * as vm from 'node:vm'
import { expandPath } from '../../../utils/path.js'
import { getCwd } from '../../../utils/cwd.js'
import { getMainThreadAgentId } from '../../../bootstrap/state.js'
import {
  getBootstrapSession,
  RootSessionSlot,
} from '../../../utils/sessionHost.js'
import type { RemoteNativeToolSession } from '../../../utils/toolCreateRuntime.js'
import {
  REPL_MAIN_THREAD_KEY,
  REPL_MAX_TIMEOUT_MS,
  REPL_MEMORY_LIMIT_ERROR,
  REPL_SYNC_RUN_MS,
  REPL_UNKNOWN_OR_OVERSIZED_HOST_CALL_ERROR,
} from '../constants.js'
import { hasCodeModeBeenUsed, isCodeModeAccepted } from '../optIn.js'
import {
  ReplHostCallValidationError,
  ReplTurnCallBudget,
  resolveReplDosLimits,
} from '../replDosGuards.js'
import { getReplSessions, NO_EVALS } from '../replSessions.js'
import { CodeModeAutoVerdictTracker } from './autoVerdict.js'
import {
  CODE_MODE_SEARCH_TOOLS_LIMITS,
  elideReplOutputPart,
  formatArgsBounded,
  formatCodeModeDescribeToolDescription,
  formatCodeModeSearchToolAbout,
  formatValueForOutput,
} from './boundedFormatting.js'
import {
  armVmCallbackInvoke,
  armVmFactoryInvoke,
  buildHostRealmBridge,
  createRealmBridgeInitSource,
  disarmVmFactoryInvoke,
  sealAsyncForRealm,
  sealForRealm,
} from './realmBridge.js'
import { quoteCodeModeShellArg } from './shellTemplate.js'
import {
  CODE_MODE_MAX_STRIDE,
  CODE_MODE_STEP_BUDGET,
  CODE_MODE_STRIDE_CLOCK_MS,
  type CodeModeEvalBinding,
  type CodeModeTurnState,
  CONSOLE_RING_BUFFER_MAX,
  MAX_CODE_MODE_TIMERS_PER_EVAL,
  MAX_LOG_ENTRY_CHARS,
  MAX_PERSISTENT_VM_SESSIONS,
  type PersistentCodeModeVmSession,
  type PollEventQueueCommandLike,
  type RawRealmBridge,
  type RealmBridge,
} from './types.js'

/**
 * Official 2.1.334 (`file.prelude.js-gnfp6qns.txt`): classify positional
 * `edit(path, a, b, c)` calls — batch mode ONLY when `Array.isArray(a) &&
 * typeof b !== 'string'` so passing an array as `old` alongside a string `next`
 * reports a type error instead of silently entering batch mode.
 */
export function isCodeModeBatchEditArgs(
  a: unknown,
  b: unknown,
): a is unknown[] {
  return Array.isArray(a) && typeof b !== 'string'
}

export type NormalizedCodeModeEditCall =
  | { kind: 'single'; input: unknown }
  | {
      kind: 'batch'
      filePath: string
      edits: Array<{
        old_string: string
        new_string: string
        replace_all?: boolean
      }>
    }

/**
 * Official 2.1.334 (`file.prelude.js`): normalize VM `Edit(...)` / `edit(...)`
 * invocations supporting both object form `{ file_path, old_string, new_string }`
 * and positional forms `edit(path, old, next, opts?)` / `edit(path, edits, opts?)`.
 */
export function normalizeCodeModeEditInvocation(
  args: readonly unknown[],
): NormalizedCodeModeEditCall {
  if (args.length === 0) {
    return { kind: 'single', input: {} }
  }
  if (typeof args[0] !== 'string') {
    return { kind: 'single', input: args[0] }
  }
  const [filePath, a, b, c] = args
  if (isCodeModeBatchEditArgs(a, b)) {
    const batchOpts =
      typeof b === 'object' && b !== null
        ? (b as { all?: unknown; replace_all?: unknown })
        : undefined
    const defaultReplaceAll =
      batchOpts?.all === true || batchOpts?.replace_all === true
    const edits: Array<{
      old_string: string
      new_string: string
      replace_all?: boolean
    }> = []
    for (let i = 0; i < a.length; i++) {
      const item = a[i]
      if (Array.isArray(item)) {
        const [oldStr, newStr, itemOpts] = item as [
          unknown,
          unknown,
          { all?: unknown; replace_all?: unknown } | undefined,
        ]
        if (typeof oldStr !== 'string' || typeof newStr !== 'string') {
          throw new TypeError(
            `Edit: batch edit ${i + 1} must be [old_string, new_string] of strings`,
          )
        }
        const replaceAll =
          itemOpts?.all === true ||
          itemOpts?.replace_all === true ||
          defaultReplaceAll
        edits.push({
          old_string: oldStr,
          new_string: newStr,
          ...(replaceAll ? { replace_all: true } : {}),
        })
      } else if (typeof item === 'object' && item !== null) {
        const rec = item as Record<string, unknown>
        const oldStr = rec.old_string ?? rec.old
        const newStr = rec.new_string ?? rec.new ?? rec.next
        if (typeof oldStr !== 'string' || typeof newStr !== 'string') {
          throw new TypeError(
            `Edit: batch edit ${i + 1} must specify string old_string and new_string`,
          )
        }
        const replaceAll =
          rec.replace_all === true || rec.all === true || defaultReplaceAll
        edits.push({
          old_string: oldStr,
          new_string: newStr,
          ...(replaceAll ? { replace_all: true } : {}),
        })
      } else {
        throw new TypeError(
          `Edit: batch edit ${i + 1} must be [old_string, new_string] or { old_string, new_string }`,
        )
      }
    }
    return { kind: 'batch', filePath, edits }
  }
  if (typeof a !== 'string' || typeof b !== 'string') {
    throw new TypeError(
      'Edit: positional edit(path, old_string, new_string) requires string old_string and new_string',
    )
  }
  const singleOpts =
    typeof c === 'object' && c !== null
      ? (c as { all?: unknown; replace_all?: unknown })
      : undefined
  const replaceAll =
    singleOpts?.all === true || singleOpts?.replace_all === true
  return {
    kind: 'single',
    input: {
      file_path: filePath,
      old_string: a,
      new_string: b,
      ...(replaceAll ? { replace_all: true } : {}),
    },
  }
}

export type CodeModeExecutorSessionState = {
  persistentVmSessionsByKey: Map<string, PersistentCodeModeVmSession>
  codeModeAutoVerdictTracker: CodeModeAutoVerdictTracker
  sessionUnsetVarsByKey: Map<string, Set<string>>
  prevConnectedMcpServers: Set<string>
  codeModeScriptSeq: number
}

const codeModeExecutorSessionSlot =
  new RootSessionSlot<CodeModeExecutorSessionState>(() => ({
    persistentVmSessionsByKey: new Map<string, PersistentCodeModeVmSession>(),
    codeModeAutoVerdictTracker: new CodeModeAutoVerdictTracker(),
    sessionUnsetVarsByKey: new Map<string, Set<string>>(),
    prevConnectedMcpServers: new Set<string>(),
    codeModeScriptSeq: 0,
  }))

export function getExecutorSessionState(
  session?: RemoteNativeToolSession,
): CodeModeExecutorSessionState {
  return codeModeExecutorSessionSlot.of(session ?? getBootstrapSession())
}

export function getCodeModeAutoVerdictTracker(
  session?: RemoteNativeToolSession,
): CodeModeAutoVerdictTracker {
  return getExecutorSessionState(session).codeModeAutoVerdictTracker
}

export function resetCodeModeRuntimeStateForTests(
  session?: RemoteNativeToolSession,
): void {
  const state = getExecutorSessionState(session)
  for (const s of state.persistentVmSessionsByKey.values()) {
    s.clearAllTimers()
  }
  state.persistentVmSessionsByKey.clear()
  state.sessionUnsetVarsByKey.clear()
  state.prevConnectedMcpServers.clear()
  state.codeModeAutoVerdictTracker.reset()
  state.codeModeScriptSeq = 0
}

const MAX_EVAL_LOGS_TOTAL_CHARS = 512 * 1024
const EVAL_LOGS_TRUNCATION_MARKER =
  '... [console output truncated: log limit reached]'

const evalLogAccountingByBinding = new WeakMap<
  CodeModeEvalBinding,
  { totalChars: number; truncated: boolean }
>()

const evalRemainingMsGetterByBinding = new WeakMap<
  CodeModeEvalBinding,
  () => number
>()

const evalStopTriggerByBinding = new WeakMap<
  CodeModeEvalBinding,
  (message: string) => void
>()

const invokeFactoryScriptBySession = new WeakMap<
  PersistentCodeModeVmSession,
  vm.Script
>()

const MAX_CODE_MODE_TIMER_DELAY_MS = 2_147_483_647

export function registerEvalRemainingMsGetter(
  binding: CodeModeEvalBinding,
  getRemainingMs: () => number,
): void {
  evalRemainingMsGetterByBinding.set(binding, getRemainingMs)
}

export function registerEvalStopTrigger(
  binding: CodeModeEvalBinding,
  triggerStop: (message: string) => void,
): void {
  evalStopTriggerByBinding.set(binding, triggerStop)
}

/**
 * Security (P0-4): Invoke a compiled VM script factory function inside the VM
 * realm via its private lexical invocation slot under `vm.Script` `{ timeout }`
 * with ZERO properties or host accessors ever placed on `sandbox`/`globalThis`.
 */
export function runVmFactoryWithTimeout(
  session: PersistentCodeModeVmSession,
  factory: unknown,
  timeoutMs: number,
): unknown {
  const invokeScript = invokeFactoryScriptBySession.get(session)
  if (invokeScript === undefined) {
    throw new Error('Code Mode VM session missing factory invocation script')
  }
  const depth = armVmFactoryInvoke(
    session.bridge,
    factory,
    session.checkBudgetFn,
    session.rawLiteralMarkerFn,
  )
  try {
    return invokeScript.runInContext(session.context, { timeout: timeoutMs })
  } finally {
    disarmVmFactoryInvoke(session.bridge, depth)
  }
}

/**
 * Security (M2): Invoke a VM callback (e.g. `setTimeout`/`setInterval` callback)
 * through the private lexical invocation slot under `vm.Script` `{ timeout }`
 * so uninstrumented single-op CPU hangs (like catastrophic regex backtracking)
 * in async timer turns are forcibly interrupted by the native VM watchdog.
 */
export function runVmCallbackWithTimeout(
  session: PersistentCodeModeVmSession,
  cb: unknown,
  args: readonly unknown[],
  timeoutMs: number,
): unknown {
  const invokeScript = invokeFactoryScriptBySession.get(session)
  if (invokeScript === undefined) {
    throw new Error('Code Mode VM session missing callback invocation script')
  }
  const depth = armVmCallbackInvoke(session.bridge, cb, args)
  try {
    return invokeScript.runInContext(session.context, { timeout: timeoutMs })
  } finally {
    disarmVmFactoryInvoke(session.bridge, depth)
  }
}

export function makeTurnState(): CodeModeTurnState {
  return {
    bound: 0,
    deadline: 0,
    lastClock: 0,
    stride: 1,
    left: 0,
    rest: 0,
    budget: CODE_MODE_STEP_BUDGET,
    stopped: false,
    budgetStopped: false,
    memoryStopped: false,
    memoryFirstRead: true,
    clockStops: 0,
    budgetStops: 0,
    memoryStops: 0,
  }
}

/**
 * Official 2.1.328 (`Go`/`Uc`/`Mr`): start a new turn — the script's own run
 * time, excluding time spent inside tool calls. `boundMs` is the actual wall
 * clock deadline; optional `reportedBoundMs` preserves the script's canonical
 * timeout message when `boundMs` is clamped to the remaining eval budget.
 */
export function startCodeModeTurn(
  turnState: CodeModeTurnState,
  boundMs: number,
  reportedBoundMs: number = boundMs,
): void {
  const s = turnState
  const now = Date.now()
  s.bound = reportedBoundMs
  s.deadline = now + boundMs
  s.lastClock = now
  s.stride = 1
  s.rest = s.budget
  s.stopped = false
  s.budgetStopped = false
  s.memoryStopped = false
  s.memoryFirstRead = true
  s.left = 0
}

/**
 * Official 2.1.328 (the counter returned by `Uc`'s injected shim) + S9a memory
 * guard (`isOverMemory`): charge one step. Throws a RangeError when the turn's
 * wall clock, step budget, or memory ceiling runs out.
 * Tool-call wait time is excluded because the turn is only re-armed on resume.
 */
export function chargeCodeModeStep(
  turnState: CodeModeTurnState,
  isOverMemory?: (isFirstRead: boolean) => boolean,
): void {
  const s = turnState
  if (s.bound === 0) return
  s.left--
  if (s.left > 0) return
  if (s.rest <= 0) {
    s.left = 0
    if (!s.budgetStopped) {
      s.budgetStopped = true
      s.budgetStops++
    }
    throw new RangeError(
      `REPL: a turn ran ${s.budget} steps, its budget (a step is one pass through a loop or one call of a function), and was stopped. A turn is the code that runs from the script's start, a tool call's result or a timer's firing until the next tool call's result or timer. End the loop, or await a tool call or a timer in it.`,
    )
  }
  const now = Date.now()
  if (now > s.deadline) {
    s.left = 0
    if (!s.stopped) {
      s.stopped = true
      s.clockStops++
    }
    // Surface the same wall-clock timeout the deadline timer reports — the
    // script overran its bound; keep the canonical "timed out after Xms" text
    // so callers see one consistent stop reason.
    throw new RangeError(`Code Mode script timed out after ${s.bound}ms`)
  }
  if (isOverMemory !== undefined) {
    const isFirstRead = s.memoryFirstRead
    s.memoryFirstRead = false
    if (isOverMemory(isFirstRead)) {
      s.left = 0
      if (!s.memoryStopped) {
        s.memoryStopped = true
        s.memoryStops++
      }
      throw new RangeError(REPL_MEMORY_LIMIT_ERROR)
    }
  }
  const stride =
    now - s.lastClock >= CODE_MODE_STRIDE_CLOCK_MS
      ? 1
      : s.stride < CODE_MODE_MAX_STRIDE
        ? s.stride * 2
        : CODE_MODE_MAX_STRIDE
  s.lastClock = now
  s.stride = stride
  const take = stride < s.rest ? stride : s.rest
  s.rest -= take
  s.left = take - 1
}

function makeOutsideEvalBinding(): CodeModeEvalBinding {
  const unavailable = async (toolName: string): Promise<never> => {
    throw new Error(`${toolName} is not available outside a REPL eval`)
  }
  return {
    outside: true,
    ended: true,
    noMoreCalls: true,
    shellKind: 'bash',
    logs: [],
    turnState: makeTurnState(),
    clampedTimeout: REPL_SYNC_RUN_MS,
    timers: new Set(),
    allowedTools: undefined,
    exposedTools: [],
    toolDescriptors: [],
    evalsAccess: NO_EVALS,
    dosLimits: resolveReplDosLimits(),
    turnCallBudget: new ReplTurnCallBudget(),
    isStopped: () => true,
    getStopMessage: () => 'Code Mode script aborted',
    isOverMemory: () => false,
    guardedCall: toolName => unavailable(String(toolName)),
    dispatchDollar: () => async () => unavailable('Bash'),
  }
}

export function getCurrentEvalBinding(
  session: PersistentCodeModeVmSession,
): CodeModeEvalBinding {
  return session.currentCall.getStore() ?? session.outsideBinding
}

export function clearTimersForEvalBinding(
  session: PersistentCodeModeVmSession,
  binding: CodeModeEvalBinding,
): void {
  for (const id of binding.timers) {
    const entry = session.timers.armed.get(id)
    if (entry !== undefined) {
      entry.clear()
      session.timers.armed.delete(id)
    }
  }
  binding.timers.clear()
}

function countNonOverlappingOccurrences(text: string, needle: string): number {
  if (needle.length === 0) return 0
  let count = 0
  let pos = 0
  while (true) {
    const idx = text.indexOf(needle, pos)
    if (idx === -1) break
    count++
    pos = idx + needle.length
  }
  return count
}

function extractBatchReadContent(readResult: unknown): {
  content?: string
  error?: string
} {
  if (typeof readResult === 'string') {
    return { content: readResult }
  }
  if (readResult !== null && typeof readResult === 'object') {
    const rec = readResult as {
      content?: unknown
      file?: { content?: unknown }
      ok?: { content?: unknown }
      error?: unknown
    }
    if (typeof rec.file?.content === 'string') {
      return { content: rec.file.content }
    }
    if (typeof rec.content === 'string') {
      return { content: rec.content }
    }
    if (typeof rec.ok?.content === 'string') {
      return { content: rec.ok.content }
    }
    if (typeof rec.error === 'string' && rec.error.length > 0) {
      return { error: rec.error }
    }
  }
  return {}
}

function halfAtStartLocal(s: string): number {
  if (s.length === 0) return 0
  const code = s.charCodeAt(0)
  return code >= 0xdc00 && code <= 0xdfff ? 1 : 0
}

function halfAtEndLocal(s: string): number {
  if (s.length === 0) return 0
  const code = s.charCodeAt(s.length - 1)
  return code >= 0xd800 && code <= 0xdbff ? 1 : 0
}

/**
 * Official 2.1.334 (`file.prelude.js:80-129`): pre-validate every edit pair in
 * a batch `edit(path, pairs, opts)` call against an in-memory copy of the file
 * before executing any disk writes, expanding surrogate boundaries and
 * throwing cleanly with the file untouched if any pair fails.
 */
export function validateCodeModeBatchEdits(
  filePath: string,
  initialContent: string,
  edits: ReadonlyArray<{
    old_string: string
    new_string: string
    replace_all?: boolean
  }>,
): Array<{
  old_string: string
  new_string: string
  replace_all?: boolean
}> {
  let text = initialContent
  const normalizedEdits: Array<{
    old_string: string
    new_string: string
    replace_all?: boolean
  }> = []
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!
    const { old_string: oldStr, new_string: newStr } = edit
    const replaceAll = edit.replace_all === true
    if (oldStr.length === 0) {
      throw new Error(
        `edit ${i + 1} of ${edits.length}: old text is empty; the file is untouched`,
      )
    }
    if (oldStr === newStr) {
      normalizedEdits.push({
        old_string: oldStr,
        new_string: newStr,
        ...(replaceAll ? { replace_all: true } : {}),
      })
      continue
    }
    const matches = countNonOverlappingOccurrences(text, oldStr)
    if (matches === 0) {
      throw new Error(
        `edit ${i + 1} of ${edits.length}: text not found in ${filePath} (after the edits before it); the file is untouched.\nText: ${oldStr}`,
      )
    }
    if (matches > 1 && !replaceAll) {
      throw new Error(
        `edit ${i + 1} of ${edits.length}: found ${matches} matches in ${filePath}, and an edit must match exactly once; the file is untouched. Pass {all: true} to replace every match, or give more surrounding text.`,
      )
    }
    const at = text.indexOf(oldStr)
    const lead = halfAtStartLocal(oldStr)
    const trail = halfAtEndLocal(oldStr)
    const before = lead > 0 ? text.slice(at - lead, at) : ''
    const after =
      trail > 0
        ? text.slice(at + oldStr.length, at + oldStr.length + trail)
        : ''
    const expandedOld = before + oldStr + after
    const expandedNew = before + newStr + after
    if (
      lead + trail > 0 &&
      countNonOverlappingOccurrences(text, expandedOld) !== matches
    ) {
      throw new Error(
        `edit ${i + 1}: the old text starts or ends in half of a character; the file is untouched`,
      )
    }
    normalizedEdits.push({
      old_string: expandedOld,
      new_string: expandedNew,
      ...(replaceAll ? { replace_all: true } : {}),
    })
    text = replaceAll
      ? text.split(expandedOld).join(expandedNew)
      : text.replace(expandedOld, () => expandedNew)
  }
  return normalizedEdits
}

export function ensureToolGlobalBound(
  session: PersistentCodeModeVmSession,
  globalName: string,
  canonicalToolName: string,
): void {
  if (session.boundToolNames.has(globalName)) return
  session.boundToolNames.add(globalName)
  if (canonicalToolName === 'Edit') {
    session.sandbox[globalName] = sealAsyncForRealm(
      session,
      async (...args: unknown[]) => {
        const normalized = normalizeCodeModeEditInvocation(args)
        const binding = getCurrentEvalBinding(session)
        if (normalized.kind === 'single') {
          return binding.guardedCall('Edit', normalized.input)
        }
        // Official 2.1.334 (`file.prelude.js:75-129`): pre-validate every edit
        // pair in memory against full untruncated file text before executing any
        // Edit writes so a failing later pair leaves the file untouched on disk.
        let plannedEdits = normalized.edits
        if (normalized.edits.length > 0) {
          let extracted: { content?: string; error?: string } | undefined
          if (binding.readFileForBatchEdit) {
            extracted = await binding.readFileForBatchEdit(normalized.filePath)
          } else {
            const resolved = expandPath(normalized.filePath, getCwd())
            const diskContent = await readFileAsync(resolved, 'utf8').catch(
              () => undefined,
            )
            if (diskContent !== undefined) {
              extracted = { content: diskContent }
            } else if (
              !binding.allowedTools ||
              binding.allowedTools.has('Read')
            ) {
              const readResult = await binding.guardedCall('Read', {
                file_path: normalized.filePath,
              })
              extracted = extractBatchReadContent(readResult)
            }
          }
          if (extracted?.error !== undefined) {
            throw new Error(`edit: ${normalized.filePath}: ${extracted.error}`)
          }
          if (extracted?.content !== undefined) {
            plannedEdits = validateCodeModeBatchEdits(
              normalized.filePath,
              extracted.content,
              normalized.edits,
            )
          } else {
            for (let i = 0; i < normalized.edits.length; i++) {
              if (normalized.edits[i]!.old_string.length === 0) {
                throw new Error(
                  `edit ${i + 1} of ${normalized.edits.length}: old text is empty; the file is untouched`,
                )
              }
            }
          }
        }
        const results: unknown[] = []
        for (const edit of plannedEdits) {
          if (edit.old_string === edit.new_string) {
            continue
          }
          results.push(
            await binding.guardedCall('Edit', {
              file_path: normalized.filePath,
              old_string: edit.old_string,
              new_string: edit.new_string,
              ...(edit.replace_all ? { replace_all: true } : {}),
            }),
          )
        }
        return {
          filePath: normalized.filePath,
          editsApplied: results.length,
          results,
        }
      },
    )
    return
  }
  session.sandbox[globalName] = sealAsyncForRealm(
    session,
    (input: unknown = {}) =>
      getCurrentEvalBinding(session).guardedCall(canonicalToolName, input),
  )
}

export function createCodeModeVmSession(): PersistentCodeModeVmSession {
  // Official `Go`/`$c`/`Tl`: the realm starts from a null-prototype sandbox and
  // exposes ONLY realm-sealed bridge objects/functions — no host intrinsics.
  // All per-eval globals are bound ONCE here and dispatch through
  // `AsyncLocalStorage` (`session.currentCall.getStore() ?? outsideBinding`)
  // so concurrent/detached evals sharing one VM never clobber each other.
  const sandbox: Record<string, unknown> = { __proto__: null } as Record<
    string,
    unknown
  >
  const rawLiteralValues = new WeakMap<object, string>()
  const currentCall = new AsyncLocalStorage<CodeModeEvalBinding>()
  const outsideBinding = makeOutsideEvalBinding()
  const timers: PersistentCodeModeVmSession['timers'] = {
    nextId: 1,
    armed: new Map(),
  }
  const clearAllTimers = (): void => {
    for (const entry of timers.armed.values()) {
      entry.clear()
      entry.owner.timers.clear()
    }
    timers.armed.clear()
  }

  const session: PersistentCodeModeVmSession = {
    sandbox,
    context: undefined as unknown as vm.Context,
    bridge: undefined as unknown as RealmBridge,
    currentCall,
    outsideBinding,
    timers,
    boundToolNames: new Set(),
    clearAllTimers,
    rawLiteralValues,
    checkBudgetFn: undefined,
    rawLiteralMarkerFn: undefined,
    consoleBuffer: [],
    consoleDropped: 0,
  }
  const getBinding = (): CodeModeEvalBinding => getCurrentEvalBinding(session)

  // Official `kee({...},{codeGeneration:{strings:false}}): eval() and
  // `new Function()` are disabled inside the realm — script code can only run
  // through the instrumented transform, so it cannot bypass the step budget.
  session.context = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  })
  // Initialize realm-side bridge capturing realm intrinsics and locking down
  // WebAssembly + Error.prepareStackTrace before any user code runs. Uses a
  // randomized per-session lexical invocation slot (never exposed on
  // `sandbox`/`globalThis`).
  const invokeSlotName = `__cm_run_${randomBytes(12).toString('hex')}`
  const rawBridge = new vm.Script(createRealmBridgeInitSource(invokeSlotName), {
    filename: 'code-mode-realm-init.js',
  }).runInContext(session.context) as RawRealmBridge
  session.bridge = buildHostRealmBridge(rawBridge)
  invokeFactoryScriptBySession.set(
    session,
    new vm.Script(`${invokeSlotName}()`, {
      filename: 'code-mode-factory-invoke.js',
    }),
  )

  // Security (E3-P1-1 / E3-P2-6 / P1-C1 / S9a): keep both the step-budget
  // checker and the raw-literal marker off `sandbox`/`self`, inject them via
  // per-eval factory parameters, enforce `isOverMemory`, and fail-closed
  // whenever invoked outside an active eval.
  session.checkBudgetFn = session.bridge.wrapSyncHostFn(() => {
    const active = getBinding()
    if (active.outside || active.ended) {
      throw new Error(active.getStopMessage())
    }
    chargeCodeModeStep(active.turnState, active.isOverMemory)
    if (active.isStopped()) {
      throw new Error(active.getStopMessage())
    }
  })

  session.rawLiteralMarkerFn = session.bridge.wrapIdentityHostFn(
    (val: unknown) => {
      if (
        val !== null &&
        typeof val === 'object' &&
        !utilTypes.isProxy(val) &&
        Object.keys(val).length === 1 &&
        Object.hasOwn(val, 'raw')
      ) {
        // Security (H2): snapshot own non-accessor string descriptor once so
        // getter redefinition cannot cause a TOCTOU mismatch.
        const desc = Object.getOwnPropertyDescriptor(val, 'raw')
        if (
          desc !== undefined &&
          !('get' in desc) &&
          !('set' in desc) &&
          typeof desc.value === 'string'
        ) {
          rawLiteralValues.set(val, desc.value)
        }
      }
      return val
    },
  )

  const assertTextWithinLimit = (text: string): string => {
    if (text.length > getBinding().dosLimits.mostTextChars) {
      throw new ReplHostCallValidationError(
        REPL_UNKNOWN_OR_OVERSIZED_HOST_CALL_ERROR,
      )
    }
    return text
  }

  // Official `Tl`: expose `atob` / `btoa` as realm-sealed sync functions.
  sandbox.atob = session.bridge.wrapSyncHostFn((input: unknown) =>
    Buffer.from(assertTextWithinLimit(String(input)), 'base64').toString(
      'binary',
    ),
  )
  sandbox.btoa = session.bridge.wrapSyncHostFn((input: unknown) =>
    Buffer.from(assertTextWithinLimit(String(input)), 'binary').toString(
      'base64',
    ),
  )

  // Official `Tl`: timers bound ONCE, tracking ownership per eval binding and
  // re-entering `currentCall.run(owner, ...)` when the timer fires.
  const armTimer = (
    cb: unknown,
    delayMs: unknown,
    args: unknown[],
    repeat: boolean,
  ): number => {
    if (typeof cb !== 'function') {
      throw new TypeError(
        `${repeat ? 'setInterval' : 'setTimeout'} callback must be a function`,
      )
    }
    const owner = getBinding()
    if (
      owner.outside ||
      owner.ended ||
      owner.noMoreCalls ||
      owner.isStopped()
    ) {
      return 0
    }
    if (owner.timers.size >= MAX_CODE_MODE_TIMERS_PER_EVAL) {
      throw new RangeError(
        `Code Mode timer limit exceeded (max ${MAX_CODE_MODE_TIMERS_PER_EVAL} active timers per eval)`,
      )
    }
    const id = timers.nextId++
    const minDelay = repeat ? 10 : 0
    const numericDelay = Number(delayMs)
    // Security (M2): clamp +Infinity / >2^31-1 delays to MAX_CODE_MODE_TIMER_DELAY_MS
    // instead of letting Node/Bun 32-bit timer overflow coerce them to 1ms.
    const ms = Number.isNaN(numericDelay)
      ? minDelay
      : numericDelay <= minDelay
        ? minDelay
        : Math.min(Math.floor(numericDelay), MAX_CODE_MODE_TIMER_DELAY_MS)
    const cancelRepeat = (): void => {
      if (repeat) {
        const entry = timers.armed.get(id)
        entry?.clear()
        owner.timers.delete(id)
        timers.armed.delete(id)
      }
    }
    const fire = (): void => {
      if (!repeat) {
        owner.timers.delete(id)
        timers.armed.delete(id)
      }
      if (
        owner.outside ||
        owner.ended ||
        owner.noMoreCalls ||
        owner.isStopped()
      ) {
        cancelRepeat()
        return
      }
      currentCall.run(owner, () => {
        const getRemaining = evalRemainingMsGetterByBinding.get(owner)
        const rawRemainingMs = getRemaining
          ? getRemaining()
          : owner.clampedTimeout
        if (
          rawRemainingMs <= 0 ||
          owner.outside ||
          owner.ended ||
          owner.noMoreCalls ||
          owner.isStopped() ||
          owner.turnState.memoryStopped ||
          owner.turnState.budget <= 0 ||
          owner.isOverMemory(false)
        ) {
          cancelRepeat()
          return
        }
        const remainingTurnMs = Math.min(owner.clampedTimeout, rawRemainingMs)
        startCodeModeTurn(
          owner.turnState,
          remainingTurnMs,
          owner.clampedTimeout,
        )
        // Security (E3-P1-1 / M2): never reset `owner.turnCallBudget` on timer
        // fire, and run the callback through `runVmCallbackWithTimeout` so
        // uninstrumented single-op CPU hangs (e.g. ReDoS) are interrupted by
        // the native VM watchdog.
        const callbackBackstopTimeout = Math.min(
          REPL_MAX_TIMEOUT_MS,
          Math.max(1, remainingTurnMs) + 250,
        )
        try {
          runVmCallbackWithTimeout(session, cb, args, callbackBackstopTimeout)
        } catch (err) {
          if (
            err &&
            typeof err === 'object' &&
            (err as { code?: unknown }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
          ) {
            owner.noMoreCalls = true
            owner.turnState.stopped = true
            cancelRepeat()
            evalStopTriggerByBinding.get(owner)?.(
              `Code Mode script timed out after ${owner.clampedTimeout}ms`,
            )
          }
          // Unhandled timer errors must not crash host process
        }
        if (
          owner.ended ||
          owner.noMoreCalls ||
          owner.isStopped() ||
          owner.turnState.stopped ||
          owner.turnState.memoryStopped
        ) {
          cancelRepeat()
        }
      })
    }
    const handle = repeat ? setInterval(fire, ms) : setTimeout(fire, ms)
    if (typeof handle.unref === 'function') handle.unref()
    const clear = repeat
      ? () => clearInterval(handle)
      : () => clearTimeout(handle)
    owner.timers.add(id)
    timers.armed.set(id, { owner, clear })
    return id
  }
  const clearTimerById = (id: unknown): void => {
    const active = getBinding()
    if (active.outside || active.ended) return
    const numId = typeof id === 'number' ? id : Number(id)
    if (!Number.isFinite(numId)) return
    const entry = timers.armed.get(numId)
    if (entry === undefined) return
    // Security (M2): enforce eval ownership so concurrent evals sharing a
    // persistent VM session cannot cancel each other's timers.
    if (entry.owner !== active) return
    entry.clear()
    entry.owner.timers.delete(numId)
    timers.armed.delete(numId)
  }
  sandbox.setTimeout = sealForRealm(
    session,
    (cb: unknown, delayMs?: unknown, ...args: unknown[]) =>
      armTimer(cb, delayMs, args, false),
  )
  sandbox.clearTimeout = sealForRealm(session, clearTimerById)
  sandbox.setInterval = sealForRealm(
    session,
    (cb: unknown, delayMs?: unknown, ...args: unknown[]) =>
      armTimer(cb, delayMs, args, true),
  )
  sandbox.clearInterval = sealForRealm(session, clearTimerById)

  // Official `Tl`/`St(e,"console",...)`: bound ONCE; writes to active eval's
  // `logs` plus session-wide ring buffer with bounded incremental serialization
  // capped at 256 KB per entry BEFORE/DURING serialization (E3-P1-1).
  const pushLog = (...args: unknown[]): void => {
    const active = getBinding()
    const mostTextChars = active.dosLimits.mostTextChars
    const entryCap = Math.min(MAX_LOG_ENTRY_CHARS, mostTextChars)
    const formatted = formatArgsBounded(args, entryCap)
    if (formatted.truncated && mostTextChars < MAX_LOG_ENTRY_CHARS) {
      throw new ReplHostCallValidationError(
        REPL_UNKNOWN_OR_OVERSIZED_HOST_CALL_ERROR,
      )
    }
    const suffix = '... [truncated]'
    const line = formatted.truncated
      ? entryCap <= suffix.length
        ? formatted.text.slice(0, entryCap)
        : `${formatted.text.slice(0, entryCap - suffix.length)}${suffix}`
      : formatted.text
    // Security (P2-7): cap per-eval `active.logs` by both entry count AND total
    // cumulative char budget (512 KB), appending a truncation marker once.
    let acc = evalLogAccountingByBinding.get(active)
    if (acc === undefined) {
      acc = { totalChars: 0, truncated: false }
      evalLogAccountingByBinding.set(active, acc)
    }
    if (!acc.truncated) {
      if (
        active.logs.length >= CONSOLE_RING_BUFFER_MAX ||
        acc.totalChars + line.length > MAX_EVAL_LOGS_TOTAL_CHARS
      ) {
        acc.truncated = true
        active.logs.push(EVAL_LOGS_TRUNCATION_MARKER)
      } else {
        active.logs.push(line)
        acc.totalChars += line.length
      }
    }
    session.consoleBuffer.push(line)
    if (session.consoleBuffer.length > CONSOLE_RING_BUFFER_MAX) {
      session.consoleBuffer.shift()
      session.consoleDropped++
    }
  }
  const sealedPushLog = sealForRealm(session, pushLog)
  sandbox.console = session.bridge.createRealmObj([
    ['log', sealedPushLog],
    ['warn', sealedPushLog],
    ['error', sealedPushLog],
    ['info', sealedPushLog],
    ['debug', sealedPushLog],
    [
      'tail',
      sealForRealm(session, (n?: unknown) => {
        const count =
          typeof n === 'number' && Number.isFinite(n) && n >= 0
            ? Math.floor(n)
            : 20
        return session.consoleBuffer.slice(-count)
      }),
    ],
    ['buffer', sealForRealm(session, () => [...session.consoleBuffer])],
    ['dropped', sealForRealm(session, () => session.consoleDropped)],
  ])
  sandbox.log = sealedPushLog

  // Official `Tl`: realm-sealed `self.running()` bound ONCE, dispatching via ALS.
  const sealedRunningHandle = session.bridge.createRealmObj([
    ['list', sealForRealm(session, () => getBinding().evalsAccess.list())],
    [
      'abort',
      sealForRealm(session, (targetId: unknown) =>
        getBinding().evalsAccess.abort(Number(targetId)),
      ),
    ],
  ])
  sandbox.running = session.bridge.wrapIdentityHostFn(() => sealedRunningHandle)
  sandbox.self = sandbox
  sandbox.preview = sealForRealm(
    session,
    (value: unknown, maxChars: unknown = 2000) => {
      const limit =
        typeof maxChars === 'number' &&
        Number.isFinite(maxChars) &&
        maxChars > 0
          ? Math.floor(maxChars)
          : 2000
      return elideReplOutputPart(formatValueForOutput(value), limit)
    },
  )

  sandbox.callTool = sealAsyncForRealm(
    session,
    (toolName: unknown, input: unknown = {}) =>
      getBinding().guardedCall(toolName, input),
  )
  sandbox.$ = session.bridge.createDollarFn(
    (first: unknown, values: unknown[]) =>
      getBinding().dispatchDollar(first, values),
    (s: unknown) => quoteCodeModeShellArg(s, getBinding().shellKind),
  )

  sandbox.searchTools = sealForRealm(
    session,
    (query: unknown, limit?: unknown) => {
      const q = assertTextWithinLimit(String(query ?? ''))
        .toLowerCase()
        .trim()
      const max =
        typeof limit === 'number' && Number.isFinite(limit) && limit > 0
          ? Math.min(Math.floor(limit), CODE_MODE_SEARCH_TOOLS_LIMITS.maxLimit)
          : CODE_MODE_SEARCH_TOOLS_LIMITS.defaultLimit
      const matches = getBinding()
        .toolDescriptors.filter(
          d =>
            !q ||
            d.name.toLowerCase().includes(q) ||
            d.description.toLowerCase().includes(q),
        )
        .slice(0, max)
      // Official 2.1.332 (#89, `ao` + `zu` in chunk-5ej2kk40.js):
      // Show long MCP tool descriptions whole where they fit in the shared
      // search budget (20,000 chars for a single match, 8,000 chars across
      // multiple matches).
      let remainingDescBudget: number =
        matches.length === 1
          ? CODE_MODE_SEARCH_TOOLS_LIMITS.mcpMaxDescChars
          : CODE_MODE_SEARCH_TOOLS_LIMITS.multiMatchDescBudget
      return matches.map(d => {
        const isMcp = d.isMcp === true || d.name.startsWith('mcp__')
        const about = formatCodeModeSearchToolAbout(
          isMcp,
          d.description,
          remainingDescBudget,
        )
        remainingDescBudget -= about.length
        return { name: d.name, about, description: about }
      })
    },
  )
  sandbox.describeTool = sealForRealm(session, (name: unknown) => {
    const targetName = assertTextWithinLimit(String(name ?? ''))
    const found = getBinding().toolDescriptors.find(d => d.name === targetName)
    if (!found) return null
    const isMcp = found.isMcp === true || found.name.startsWith('mcp__')
    return {
      name: found.name,
      description: formatCodeModeDescribeToolDescription(
        isMcp,
        found.description,
      ),
    }
  })
  sandbox.tools = session.bridge.createRealmObj([
    [
      'list',
      sealForRealm(session, () => {
        const b = getBinding()
        return b.allowedTools ? [...b.allowedTools] : [...b.exposedTools]
      }),
    ],
  ])

  return session
}

export function getOrCreatePersistentVmSession(
  sessionKey: string,
  session?: RemoteNativeToolSession,
): PersistentCodeModeVmSession {
  const { persistentVmSessionsByKey, sessionUnsetVarsByKey } =
    getExecutorSessionState(session)
  const existing = persistentVmSessionsByKey.get(sessionKey)
  if (existing) {
    // Refresh LRU order
    persistentVmSessionsByKey.delete(sessionKey)
    persistentVmSessionsByKey.set(sessionKey, existing)
    return existing
  }
  if (persistentVmSessionsByKey.size >= MAX_PERSISTENT_VM_SESSIONS) {
    const oldestKey = persistentVmSessionsByKey.keys().next().value
    if (oldestKey !== undefined) {
      persistentVmSessionsByKey.get(oldestKey)?.clearAllTimers()
      persistentVmSessionsByKey.delete(oldestKey)
      sessionUnsetVarsByKey.delete(oldestKey)
    }
  }
  const created = createCodeModeVmSession()
  persistentVmSessionsByKey.set(sessionKey, created)
  getReplSessions().set(sessionKey, created)
  return created
}

/**
 * Clear persistent Code Mode VM context(s) and unset-var tracking (on session
 * reset, clear, or eviction).
 */
export function clearCodeModeVmSession(
  sessionKey?: string,
  session?: RemoteNativeToolSession,
): void {
  const { persistentVmSessionsByKey, sessionUnsetVarsByKey } =
    getExecutorSessionState(session)
  if (sessionKey !== undefined) {
    persistentVmSessionsByKey.get(sessionKey)?.clearAllTimers()
    persistentVmSessionsByKey.delete(sessionKey)
    sessionUnsetVarsByKey.delete(sessionKey)
    const sessions = getReplSessions()
    sessions.clear([sessionKey])
    sessions.release(sessionKey)
  } else {
    for (const s of persistentVmSessionsByKey.values()) {
      s.clearAllTimers()
    }
    persistentVmSessionsByKey.clear()
    sessionUnsetVarsByKey.clear()
    getReplSessions().clear()
  }
}

function settleDroppedPollEvents(
  removed: readonly PollEventQueueCommandLike[],
  reason: string,
): void {
  for (const cmd of removed) {
    cmd.pollEvent?.settleDropped?.(
      new Error(`poll event discarded undelivered: ${reason}`),
    )
  }
}

function extractEvalIdFromPollEnvelope(
  envelope: string | undefined,
): number | undefined {
  if (!envelope) return undefined
  const m = /\beval="(\d+)"/.exec(envelope)
  if (!m) return undefined
  const id = Number(m[1])
  return Number.isFinite(id) ? id : undefined
}

function isMainThreadPollCommand(cmd: PollEventQueueCommandLike): boolean {
  if (cmd.agentId === undefined) return true
  try {
    return cmd.agentId === getMainThreadAgentId()
  } catch {
    return false
  }
}

/**
 * Official `endMainThreadConversation` (`chunk@313694282.js @8309`):
 * Clears ONLY the main-thread (`REPL_MAIN_THREAD_KEY`) Code Mode VM session
 * and `ReplSessions` entry (preserving surviving background subagents' VMs!),
 * removes main-thread Code Mode `poll-event` items from the message queue,
 * and resets `codeModeAutoVerdictTracker`.
 */
export function endMainThreadConversation(
  reason = 'the conversation was cleared',
  keepToolUseIds: readonly string[] = [],
  queueOverride?: {
    removeByFilter: (
      predicate: (cmd: PollEventQueueCommandLike) => boolean,
    ) => PollEventQueueCommandLike[]
  },
): void {
  const {
    persistentVmSessionsByKey,
    sessionUnsetVarsByKey,
    codeModeAutoVerdictTracker,
  } = getExecutorSessionState()
  const sessions = getReplSessions()
  const hasMainState =
    isCodeModeAccepted() ||
    hasCodeModeBeenUsed() ||
    persistentVmSessionsByKey.has(REPL_MAIN_THREAD_KEY) ||
    sessions.has(REPL_MAIN_THREAD_KEY) ||
    sessions.depth(REPL_MAIN_THREAD_KEY) > 0 ||
    sessions.outstanding(REPL_MAIN_THREAD_KEY) > 0
  if (!hasMainState) {
    codeModeAutoVerdictTracker.reset()
    return
  }

  const keptIds = sessions.evalIdsOf(REPL_MAIN_THREAD_KEY, keepToolUseIds)
  const keptPred =
    keptIds.size === 0 ? undefined : (id: number) => keptIds.has(id)
  sessions.clear([REPL_MAIN_THREAD_KEY], keptPred)
  sessions.release(REPL_MAIN_THREAD_KEY)
  persistentVmSessionsByKey.get(REPL_MAIN_THREAD_KEY)?.clearAllTimers()
  persistentVmSessionsByKey.delete(REPL_MAIN_THREAD_KEY)
  sessionUnsetVarsByKey.delete(REPL_MAIN_THREAD_KEY)

  const shouldRemove = (cmd: PollEventQueueCommandLike): boolean => {
    if (cmd.mode !== 'poll-event') return false
    const kind = cmd.pollEvent?.kind
    if (kind !== 'repl-eval' && kind !== 'repl-status') return false
    if (!isMainThreadPollCommand(cmd)) return false
    if (keptPred !== undefined) {
      const evalId = extractEvalIdFromPollEnvelope(cmd.pollEvent?.envelope)
      if (evalId !== undefined && keptPred(evalId)) return false
    }
    return true
  }

  try {
    if (queueOverride) {
      settleDroppedPollEvents(
        queueOverride.removeByFilter(shouldRemove),
        reason,
      )
    } else {
      /* eslint-disable @typescript-eslint/no-require-imports */
      const mqm =
        require('../../../utils/messageQueueManager.js') as typeof import('../../../utils/messageQueueManager.js')
      /* eslint-enable @typescript-eslint/no-require-imports */
      const removed = mqm.removeByFilter(cmd =>
        shouldRemove(cmd as unknown as PollEventQueueCommandLike),
      )
      settleDroppedPollEvents(
        removed as unknown as PollEventQueueCommandLike[],
        reason,
      )
    }
  } catch {
    // Best-effort outside full message queue lifecycle
  }

  codeModeAutoVerdictTracker.reset()
}

/**
 * Official `endSubagentRepl` (`chunk@313694282.js @8551`):
 * Clears, releases, and forgets ONLY `agentId`'s Code Mode VM session and
 * `ReplSessions` entry, and drops that subagent's queued `poll-event` items
 * without disturbing the main thread or sibling subagents.
 */
export function endSubagentRepl(
  agentId: string,
  queueOverride?: {
    removeByFilter: (
      predicate: (cmd: PollEventQueueCommandLike) => boolean,
    ) => PollEventQueueCommandLike[]
  },
): void {
  const { persistentVmSessionsByKey, sessionUnsetVarsByKey } =
    getExecutorSessionState()
  const sessions = getReplSessions()
  const hasAgentState =
    isCodeModeAccepted() ||
    hasCodeModeBeenUsed() ||
    persistentVmSessionsByKey.has(agentId) ||
    sessions.has(agentId) ||
    sessions.depth(agentId) > 0 ||
    sessions.outstanding(agentId) > 0
  if (!hasAgentState) return

  sessions.clear([agentId])
  sessions.release(agentId)
  sessions.forget(agentId)
  persistentVmSessionsByKey.get(agentId)?.clearAllTimers()
  persistentVmSessionsByKey.delete(agentId)
  sessionUnsetVarsByKey.delete(agentId)

  const shouldRemove = (cmd: PollEventQueueCommandLike): boolean =>
    cmd.mode === 'poll-event' && cmd.agentId === agentId
  const reason = 'the subagent that ran the script ended its run'

  try {
    if (queueOverride) {
      settleDroppedPollEvents(
        queueOverride.removeByFilter(shouldRemove),
        reason,
      )
    } else {
      /* eslint-disable @typescript-eslint/no-require-imports */
      const mqm =
        require('../../../utils/messageQueueManager.js') as typeof import('../../../utils/messageQueueManager.js')
      /* eslint-enable @typescript-eslint/no-require-imports */
      const removed = mqm.removeByFilter(cmd =>
        shouldRemove(cmd as unknown as PollEventQueueCommandLike),
      )
      settleDroppedPollEvents(
        removed as unknown as PollEventQueueCommandLike[],
        reason,
      )
    }
  } catch {
    // Best-effort outside full message queue lifecycle
  }
}

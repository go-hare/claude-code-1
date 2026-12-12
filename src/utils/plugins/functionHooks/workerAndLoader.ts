/**
 * Function hooks submodule: workerAndLoader
 * Extracted from src/utils/plugins/functionHooksModules.ts.
 */
import { registerCleanup } from '../../cleanupRegistry.js'
import { logForDebugging } from '../../debug.js'
import { distRoot } from '../../distRoot.js'
import { setPromptInputStoreValue } from '../../promptInputCursorStore.js'
import { getActiveSessionFromAls, runWithSession } from '../../sessionHost.js'
import type { Session } from '../../sessionRoot.js'
import {
  disposePluginClients,
  forgetPluginSurfaceModules,
  hardenVmIsolateContext,
  loadScannedSurfaceModules,
  scanClientModulePaths,
  setClientFaultReporter,
  setClientMessageCancelHandler,
  setClientMessagePostHandler,
  setClientTerminalSize,
  setPluginSurfaceModules,
  type SurfaceModuleScan,
} from '../functionHooksClient.js'
import type { HopFloor } from '../functionHooksHop.js'
import { loadTypeScript } from '../pluginHooksValidate.js'
import {
  forgetAllPluginRegisteredTools,
  forgetPluginRegisteredTools,
} from '../pluginToolRegistry.js'
import { createHash } from 'crypto'
import { existsSync, readFileSync, realpathSync } from 'fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import vm, {
  createContext,
  runInContext,
  Script,
  type Context,
  type SourceTextModule,
} from 'vm'
import { MessageChannel, Worker, type MessagePort } from 'worker_threads'
import {
  GLOBAL_FRAGMENT_SYMBOL,
  HOOKS_WORKER_OVERRUN_CAP,
  MAX_HOOK_VM_DEPTH,
  MAX_SCAN_SCOPE_DEPTH,
  REGISTER_FILE,
  SUPPRESSED_PROXY_SKIP,
  assertHookValueDepth,
  describeThrown,
  isEventRecord,
  parseFunctionHookPattern,
  suppressedRemovedMessage,
} from './constants.js'
import {
  bumpFaultRenderFv,
  cancelClientMessage,
  dispatchClientFault,
  enqueueClientMessage,
  resetClientFaultRuns,
  resetClientMessageQueue,
} from './faultRender.js'
import { PRESS_ANSWER_MS } from './heldPressStore.js'
import {
  fillUnappliedRewriteEffect,
  noteHookSkipFirst,
  recordHooksPassedBy,
  runFunctionHookChain,
} from './hookChain.js'
import { handleHostOp } from './hostOp.js'
import { notifyPanesListeners } from './panes.js'
import {
  resolveAllPaneCloseWaiters,
  setSessionAwakeHold,
} from './runtimeWave334.js'
import {
  getActiveSessionStartFrame,
  validateLateSessionStartHooks,
} from './runtimeWave337.js'
import {
  closeAllHeldProcesses,
  closeHeldProcessesForEnvironment,
} from './processAndIo.js'
import {
  claudeCodeModule,
  closeCallStreamsForEnvironment,
  createClaudeCodeExports,
  getSuppressedInterfaceMeta,
} from './pluginEngine.js'
import {
  clearSessionAuthHandles,
  forgetPluginSessionAuthHandles,
  mergeSettings,
} from './settingsAndEnv.js'
import {
  activeHookOriginAls,
  activeHookServingAls,
  bumpRasterFrames,
  fhState,
  forgetPluginCommands,
  hasMatchingFunctionHook,
  notifyFunctionHooksModulesLoaded,
  reportHeadlessInlineModStderr,
  runtimeBridge,
} from './state.js'
import { themeClearOnUnload } from './theme.js'
import {
  awaitPluginToolSessionUnmount,
  dropPluginAgentDefinitions,
  forgetPluginOwnedMcpServers,
  pluginRegisterRefusedLine,
  runPluginRegister,
} from './toolsAndAgents.js'
import type {
  FunctionHookHandler,
  FunctionHookPlugin,
  FunctionHookTail,
  FunctionHooksWorkerClientLike,
  HookCallOrigin,
  HookOriginEntry,
  HookServingContext,
  LeftoverHooksModule,
  LoadedFunctionHook,
  LoadedFunctionHooksModule,
  PendingJob,
  WorkerModule,
  WorkerReply,
} from './types.js'
import { flattenUiResolveChildren } from './uiResolve.js'
import { checkMatcher, uiRenderMatcherNeverRuns } from './uiValidation.js'

const WORKER_ALLOWED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'USERNAME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'NODE_ENV',
  'TZ',
  'CLAUDE_CODE_JIT_POLICY_AFTER_STARTUP',
])

/**
 * Build a minimal allowlisted environment for the function-hooks worker thread
 * so host API keys, database/proxy URLs, and credentials are never present in
 * worker `process.env`.
 */
export function buildScrubbedWorkerEnv(
  explicitPluginEnv?: Record<string, string>,
): Record<string, string> {
  const safe: Record<string, string> = {}
  for (const [key, val] of Object.entries(process.env)) {
    if (val === undefined) continue
    const upper = key.toUpperCase()
    if (WORKER_ALLOWED_ENV_KEYS.has(upper) || upper.startsWith('LC_')) {
      safe[key] = val
    }
  }
  if (explicitPluginEnv) {
    for (const [key, val] of Object.entries(explicitPluginEnv)) {
      if (typeof val === 'string') safe[key] = val
    }
  }
  return safe
}

/**
 * Resolve the functionHooksWorker module URL across both dev (`src/`) and
 * built (`dist/`) layouts under Bun and Node.js without unprotected `import.meta.dir`.
 */
export function resolveFunctionHooksWorkerUrl(): URL {
  const here = dirname(fileURLToPath(import.meta.url))
  const execDir = dirname(process.execPath)
  const candidates = [
    join(here, 'functionHooksWorker.js'),
    join(here, 'utils', 'plugins', 'functionHooksWorker.js'),
    join(here, 'src', 'utils', 'plugins', 'functionHooksWorker.js'),
    join(here, '..', 'functionHooksWorker.ts'),
    join(execDir, 'functionHooksWorker.js'),
    join(dirname(execDir), 'functionHooksWorker.js'),
    join(distRoot, 'functionHooksWorker.js'),
    join(distRoot, 'src', 'utils', 'plugins', 'functionHooksWorker.ts'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return pathToFileURL(candidate)
    }
  }
  return pathToFileURL(join(distRoot, 'functionHooksWorker.js'))
}

export function setLoadedFunctionHooksModules(
  modules: readonly LoadedFunctionHooksModule[],
): string[] {
  fhState().workerOwnsDispatch = false
  fhState().pluginAgents.clear()
  fhState().pluginAgentSpawns.clear()
  fhState().pluginSpawnCallers.clear()
  forgetPluginCommands()
  // densable: nuclear replace must removeMcpServer for every prior Xj key —
  // clearPluginToolRegistryForTests alone leaves orphan MCP mounts (r_o).
  // Fire-and-forget here (sync API); SAME_THREAD load awaits the returned keys.
  // Pending-removal set skips densable r_o until remount.
  const removedKeys = forgetAllPluginRegisteredTools()
  void awaitPluginToolSessionUnmount(removedKeys)
  for (const name of fhState().pluginOwnedMcpServers.keys()) {
    forgetPluginOwnedMcpServers(name)
  }
  fhState().pluginMcpConnections.clear()
  void closeAllHeldProcesses('unload')
  fhState().pluginStore.clear()
  fhState().skipFirstLog.clear()
  fhState().skipPersistOnce.clear()
  fhState().promptBoxText = ''
  fhState().promptBoxCursor = 0
  setPromptInputStoreValue('')
  clearSessionAuthHandles()
  fhState().uiResolvePressCounter = 0
  for (const entry of fhState().clockCallbacks) entry.cancel()
  fhState().clockCallbacks.length = 0
  fhState().configOverlay.clear()
  fhState().settingsOverlay.clear()
  fhState().pluginPanes.length = 0
  fhState().paneOpenIds.clear()
  fhState().shownPaneId = null
  fhState().focusedPaneId = null
  fhState().paneClosing.clear()
  fhState().unplacedPanes.length = 0
  fhState().askedPanes.length = 0
  fhState().paneFocusRequest = null
  fhState().panePlacements = 0
  fhState().askedPanesSeeded = false
  fhState().panesTerminalSize = undefined
  setClientTerminalSize(undefined)
  fhState().ideSites.clear()
  fhState().paneRemountGeneration.clear()
  fhState().pluginInputSeatStore.setState(() => new Map())
  fhState().pluginSelectSeatStore.setState(() => new Map())
  fhState().pluginFieldSeatGenerationStore.setState(() => new Map())
  resolveAllPaneCloseWaiters()
  notifyPanesListeners()
  resetClientFaultRuns()
  resetClientMessageQueue()
  fhState().pluginDrawings.length = 0
  fhState().lastUiRenderPlugin = ''
  fhState().pluginSites.length = 0
  fhState().pluginFocusSites.clear()
  fhState().focusSiteDraws.clear()
  fhState().pressHandlers.clear()
  fhState().clientPressHandlesByPlugin.clear()
  fhState().pluginToastLastAt.clear()
  fhState().resolvedTables.clear()
  fhState().resolvedByKey.clear()
  fhState().finalizedEnvironments.clear()
  fhState().lastInterfaceCallers = []
  fhState().interfaceCallerStack.length = 0
  disposePluginClients()
  forgetPluginSurfaceModules()
  replaceLoadedFunctionHooksModules(modules)
  return removedKeys
}

function replaceLoadedFunctionHooksModules(
  modules: readonly LoadedFunctionHooksModule[],
): void {
  fhState().hookRegistrationEpoch += 1
  fhState().environmentArgs.clear()
  fhState().loadedModules = modules.map(mod => {
    const entry: LoadedFunctionHooksModule = {
      name: mod.name,
      root: mod.root,
      patterns: [...mod.patterns],
      hooks: [...(mod.hooks ?? [])],
      status: mod.status ?? 'live',
      ...(mod.surfaceModules !== undefined && {
        surfaceModules: [...mod.surfaceModules],
      }),
      ...(mod.pluginStorageId !== undefined && {
        pluginStorageId: mod.pluginStorageId,
      }),
      ...(mod.isOfficial !== undefined && { isOfficial: mod.isOfficial }),
      ...(mod.pluginVersion !== undefined && {
        pluginVersion: mod.pluginVersion,
      }),
      ...(mod.link !== undefined && { link: mod.link }),
      ...(mod.tier !== undefined && { tier: mod.tier }),
      ...(mod.isManaged !== undefined && { isManaged: mod.isManaged }),
      ...(mod.isCore !== undefined && { isCore: mod.isCore }),
      ...(mod.native !== undefined && { native: mod.native }),
      ...(mod.environmentId !== undefined && {
        environmentId: mod.environmentId,
      }),
    }
    if (entry.status !== 'unloaded') {
      fhState().environmentArgs.set(entry.environmentId ?? entry.name, entry)
    }
    return entry
  })
  for (const mod of fhState().loadedModules) {
    setPluginSurfaceModules(mod.name, mod.root, mod.surfaceModules ?? [])
  }
  // densable 2.1.289: load/reload pushes ui_invalidate for ui.render so mounted
  // Pane/AbovePrompt/UserMessage sites re-ask (gold E1e.onInvalidate → Vi).
  bumpFaultRenderFv()
  bumpRasterFrames()
  // densable 2.1.289: Client fail → owning plugin ui.fault only
  setClientFaultReporter(
    fhState().loadedModules.length > 0
      ? report => {
          void dispatchClientFault(report).catch(err => {
            logForDebugging(
              `ui.fault ${report.plugin}/${report.element}: the chain threw (${describeThrown(err)}); no reply`,
              { level: 'warn' },
            )
          })
        }
      : undefined,
  )
  setClientMessagePostHandler(
    fhState().loadedModules.length > 0 ? enqueueClientMessage : undefined,
  )
  setClientMessageCancelHandler(
    fhState().loadedModules.length > 0 ? cancelClientMessage : undefined,
  )
  // densable `dse` — `Azn.get()?.(e)` after a module replace. `yn` owns the
  // callback (`Azn.set`); this hub does not raise session.start itself.
  notifyFunctionHooksModulesLoaded(fhState().loadedModules)
}

const WORKER_FLUSH_TIMEOUT_MS = 5_000

function resolveContextWindowSizeForModel(model: string): number {
  try {
    const { getContextWindowForModel } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../context.js') as typeof import('../../context.js')
    const { getModelBetas } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../betas.js') as typeof import('../../betas.js')
    const size = getContextWindowForModel(model, getModelBetas(model))
    if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
      return size
    }
  } catch {
    // fall back to model suffix heuristic when context module unavailable
  }
  return model.includes('[1m]') ? 1_000_000 : 200_000
}

/**
 * Official 2.1.337 (`claude-code.d.ts` runtime alignment):
 * - Normalize `PromptHint` `isShellMode?: true` when shell (`!`) mode is active.
 * - Populate `context_window: { context_window_size }` on classic hook payloads
 *   that carry `model` (excluding `SessionStart`).
 */
export function enrichDispatchPayload(
  event: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  let enriched = payload
  const isPromptHint =
    event === 'ui.render' &&
    (payload.site === 'PromptHint' || payload.component === 'PromptHint')
  if (isPromptHint) {
    const shellActive = payload.isShellMode === true || payload.mode === 'bash'
    if (shellActive && payload.isShellMode !== true) {
      enriched = { ...enriched, isShellMode: true as const }
    } else if (!shellActive && 'isShellMode' in enriched) {
      const rest = { ...enriched }
      delete rest.isShellMode
      enriched = rest
    }
  }
  const hookEventName =
    typeof payload.hook_event_name === 'string'
      ? payload.hook_event_name
      : event
  if (
    typeof payload.model === 'string' &&
    payload.model.length > 0 &&
    hookEventName !== 'SessionStart' &&
    payload.context_window === undefined
  ) {
    enriched = {
      ...enriched,
      context_window: {
        context_window_size: resolveContextWindowSizeForModel(payload.model),
      },
    }
  }
  return enriched
}

export class FunctionHooksWorkerClient
  implements FunctionHooksWorkerClientLike
{
  died: string | undefined
  private readonly worker: Worker
  private nextId = 0
  /** densable `names` — environmentId → plugin. */
  private readonly names = new Map<string, string>()
  /** densable `overruns` — consecutive ignored-signal counts. */
  private readonly overruns = new Map<string, number>()
  private readonly inFlight = new Map<number, PendingJob>()
  private readonly pendingCalls = new Map<
    number,
    { resolve: (reply: WorkerReply) => void; reject: (err: Error) => void }
  >()
  private readonly pendingPresses = new Map<
    number,
    {
      resolve: (reply: WorkerReply) => void
      reject: (err: Error) => void
      timer?: ReturnType<typeof setTimeout>
    }
  >()
  private readonly pendingBuilds = new Map<
    string,
    { resolve: (reply: WorkerReply) => void; reject: (err: Error) => void }
  >()
  private readonly pendingResolves = new Map<
    number,
    { resolve: (reply: WorkerReply) => void; reject: (err: Error) => void }
  >()
  private readonly pendingFlushes = new Map<
    number,
    {
      resolve: (flushId: number) => void
      reject: (err: Error) => void
      timer?: ReturnType<typeof setTimeout>
    }
  >()
  private readonly loads = new Map<
    string,
    { resolve: (reply: WorkerReply) => void; reject: (err: Error) => void }
  >()
  private readonly ports = new Map<string, MessagePort>()
  private readonly pendingHostAborts = new Map<
    string,
    { ac: AbortController; environmentId: string }
  >()
  private readonly openHostStreams = new Map<
    string,
    { iter: AsyncIterator<unknown>; ac: AbortController }
  >()
  private readonly openingHostStreamAborts = new Map<string, AbortController>()
  private readonly closingHostStreams = new Set<string>()
  private readonly ownerSessionRef: WeakRef<Session> | undefined
  private unregisterCleanup: (() => void) | undefined
  private callCounter = 0
  private pressCounter = 0
  private resolveCounter = 0
  private workerExited = false
  private workerExitCode = 0
  private workerOnline = false
  private terminatePromise: Promise<number> | undefined
  culpritPlugin?: string

  get isOnline(): boolean {
    return this.workerOnline
  }

  private runInOwnerSession<T>(fn: () => T): T {
    const owner = this.ownerSessionRef?.deref()
    if (owner !== undefined && getActiveSessionFromAls() !== owner) {
      return runWithSession(owner, fn)
    }
    return fn()
  }

  constructor() {
    const activeRoot = getActiveSessionFromAls()?.root
    this.ownerSessionRef = activeRoot ? new WeakRef(activeRoot) : undefined
    const stamp = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
    const marks = new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT)
    this.worker = new Worker(resolveFunctionHooksWorkerUrl(), {
      workerData: { stamp, marks },
      env: buildScrubbedWorkerEnv(),
    })
    this.worker.unref()
    this.unregisterCleanup = registerCleanup(async () => {
      await this.stop().catch(() => {})
    })
    this.worker.on('error', err =>
      this.runInOwnerSession(() =>
        this.markDied(err instanceof Error ? err.message : String(err)),
      ),
    )
    this.worker.on('exit', code => {
      this.workerExited = true
      this.workerExitCode = code
      if (code !== 0) {
        this.runInOwnerSession(() =>
          this.markDied(`hooks worker exited ${code}`),
        )
      }
    })
    this.worker.on('message', (message: WorkerReply) => {
      this.runInOwnerSession(() => this.handleWorkerMessage(message))
    })
  }

  private handleWorkerMessage(message: WorkerReply): void {
    if (this.died !== undefined) return
    if (message.type === 'online') {
      this.workerOnline = true
      return
    }
    if (message.type === 'hooked') {
      const envId = message.environmentId ?? ''
      const registered = Array.isArray(message.registered)
        ? (message.registered as Array<{
            pattern?: unknown
            matcher?: unknown
          }>)
        : []
      const patterns = registered
        .map(item => (typeof item?.pattern === 'string' ? item.pattern : ''))
        .filter(Boolean)
      if (envId !== '' && patterns.length > 0) {
        const target = fhState().loadedModules.find(
          mod =>
            (mod.environmentId ?? mod.name) === envId || mod.name === envId,
        )
        if (target) {
          const nextPatterns = [...target.patterns]
          const nextHooks = [...(target.hooks ?? [])]
          for (const item of registered) {
            if (typeof item?.pattern !== 'string') continue
            if (!nextPatterns.includes(item.pattern)) {
              nextPatterns.push(item.pattern)
            }
            nextHooks.push({
              pattern: item.pattern,
              matcher: item.matcher,
              hook: () => undefined,
            })
          }
          target.patterns = nextPatterns
          target.hooks = nextHooks
          fhState().hookRegistrationEpoch += 1
        }
        this.post({
          type: 'hooks_taken',
          environmentId: envId,
          patterns,
        })
      }
      return
    }
    if (message.type === 'next_abort' || message.type === 'next_close') {
      const job = this.inFlight.get(message.id ?? -1)
      const nextId = message.nextId ?? -1
      const openStream = job?.openedNextStreams?.get(nextId)
      if (openStream) {
        job?.openedNextStreams?.delete(nextId)
        if (typeof openStream.return === 'function') {
          void Promise.resolve(openStream.return(undefined)).catch(() => {})
        }
      }
      return
    }
    if (message.type === 'log') {
      const level =
        message.level === 'error' || message.level === 'warn'
          ? message.level
          : 'debug'
      logForDebugging(String(message.text ?? ''), { level })
      return
    }
    if (message.type === 'hook_failed') {
      this.noteHookFailed(message)
      return
    }
    if (message.type === 'passed_by') {
      if (message.sighting) {
        recordHooksPassedBy({
          plugins: [message.sighting.plugin],
          event: message.sighting.event,
          by: message.sighting.by,
        })
      }
      return
    }
    if (message.type === 'unhandled') {
      logForDebugging(
        `hooks worker unhandled rejection: ${String(message.error ?? '')}`,
        { level: 'warn' },
      )
      return
    }
    if (message.type === 'next') {
      const job = this.inFlight.get(message.id ?? -1)
      if (!job || !job.tail) {
        this.post({
          type: 'next_error',
          id: message.id,
          nextId: message.nextId,
          error: 'dispatch settled',
        })
        return
      }
      const nextFloors = Array.isArray(message.floors)
        ? (message.floors as readonly HopFloor[])
        : undefined
      void Promise.resolve()
        .then(() =>
          job.tail!(
            isEventRecord(message.argument) ? message.argument : {},
            nextFloors,
          ),
        )
        .then(
          value => {
            try {
              this.post({
                type: 'next_result',
                id: message.id,
                nextId: message.nextId,
                result: value,
              })
            } catch (postErr) {
              this.post({
                type: 'next_error',
                id: message.id,
                nextId: message.nextId,
                error:
                  postErr instanceof Error ? postErr.message : String(postErr),
              })
            }
          },
          err => {
            this.post({
              type: 'next_error',
              id: message.id,
              nextId: message.nextId,
              error: err instanceof Error ? err.message : String(err),
            })
          },
        )
      return
    }
    if (message.type === 'next_pull') {
      const job = this.inFlight.get(message.id ?? -1)
      const nextId = message.nextId ?? -1
      if (!job || !job.openNextStream || !job.openedNextStreams) {
        this.post({
          type: 'next_error',
          id: message.id,
          nextId,
          error: 'dispatch settled',
        })
        return
      }
      let gen = job.openedNextStreams.get(nextId)
      if (!gen) {
        if (!message.open) {
          this.post({
            type: 'next_error',
            id: message.id,
            nextId,
            error: 'no stream is open under this nextId',
          })
          return
        }
        try {
          const arg = isEventRecord(message.open.argument)
            ? message.open.argument
            : {}
          gen = job.openNextStream(arg)
          job.openedNextStreams.set(nextId, gen)
        } catch (openErr) {
          this.post({
            type: 'next_error',
            id: message.id,
            nextId,
            error: openErr instanceof Error ? openErr.message : String(openErr),
          })
          return
        }
      }
      void gen.next().then(
        step => {
          if (step.done === true) {
            job.openedNextStreams?.delete(nextId)
          }
          try {
            this.post({
              type: 'next_step',
              id: message.id,
              nextId,
              step: { done: step.done === true, value: step.value },
            })
          } catch (postErr) {
            this.post({
              type: 'next_error',
              id: message.id,
              nextId,
              error: `a chunk that is not plain data: ${
                postErr instanceof Error ? postErr.message : String(postErr)
              }`,
            })
          }
        },
        err => {
          job.openedNextStreams?.delete(nextId)
          this.post({
            type: 'next_error',
            id: message.id,
            nextId,
            error: err instanceof Error ? err.message : String(err),
          })
        },
      )
      return
    }
    if (message.type === 'loaded' || message.type === 'load_error') {
      const load = this.loads.get(message.environmentId ?? '')
      if (!load) return
      this.loads.delete(message.environmentId ?? '')
      if (message.type === 'load_error') {
        this.names.delete(message.environmentId ?? '')
        load.reject(new Error(message.error ?? 'load_error'))
      } else load.resolve(message)
      return
    }
    if (message.type === 'built' || message.type === 'built_error') {
      const build = this.pendingBuilds.get(message.environmentId ?? '')
      if (!build) return
      this.pendingBuilds.delete(message.environmentId ?? '')
      if (message.type === 'built_error')
        build.reject(new Error(message.error ?? 'built_error'))
      else build.resolve(message)
      return
    }
    if (message.type === 'resolved' || message.type === 'resolve_error') {
      const resolveJob = this.pendingResolves.get(message.resolveId ?? -1)
      if (!resolveJob) return
      this.pendingResolves.delete(message.resolveId ?? -1)
      if (message.type === 'resolve_error')
        resolveJob.reject(new Error(message.error ?? 'resolve_error'))
      else resolveJob.resolve(message)
      return
    }
    if (message.type === 'call_result' || message.type === 'call_error') {
      const call = this.pendingCalls.get(message.callId ?? -1)
      if (!call) return
      this.pendingCalls.delete(message.callId ?? -1)
      if (message.type === 'call_error')
        call.reject(new Error(message.error ?? 'call_error'))
      else call.resolve(message)
      return
    }
    if (message.type === 'flushed') {
      const rawFlushId = (message as WorkerReply & { flushId?: unknown })
        .flushId
      const flushId = typeof rawFlushId === 'number' ? rawFlushId : -1
      const flushJob = this.pendingFlushes.get(flushId)
      if (!flushJob) return
      this.pendingFlushes.delete(flushId)
      if (flushJob.timer !== undefined) clearTimeout(flushJob.timer)
      flushJob.resolve(flushId)
      return
    }
    if (message.type === 'press_result' || message.type === 'press_error') {
      const press = this.pendingPresses.get(message.pressId ?? -1)
      if (!press) return
      this.pendingPresses.delete(message.pressId ?? -1)
      if (press.timer !== undefined) clearTimeout(press.timer)
      if (message.type === 'press_error')
        press.reject(new Error(message.error ?? 'press_error'))
      else press.resolve(message)
      return
    }
    const job = this.inFlight.get(message.id ?? -1)
    if (!job) return
    if (job.isStream) {
      const pull = job.streamPull
      job.streamPull = undefined
      if (message.type === 'error') {
        this.inFlight.delete(message.id ?? -1)
        const err = new Error(message.error ?? 'hooks worker failed')
        if (pull) pull.reject(err)
        else job.reject(err)
        return
      }
      if (message.type === 'stream_step' && message.step !== undefined) {
        if (message.step.done) {
          this.inFlight.delete(message.id ?? -1)
          this.clearOverruns(job)
        }
        pull?.resolve(message.step)
        return
      }
    }
    this.inFlight.delete(message.id ?? -1)
    if (message.type === 'error')
      job.reject(new Error(message.error ?? 'hooks worker failed'))
    else {
      // densable `Yae` — successful dispatch clears overruns for live envs.
      this.clearOverruns(job)
      job.resolve(message)
    }
  }

  /** densable `Yae`. */
  private clearOverruns(job: PendingJob): void {
    for (const environmentId of job.environments) {
      const plugin = this.names.get(environmentId)
      if (plugin !== undefined && !job.failed.has(plugin)) {
        this.overruns.delete(plugin)
      }
    }
  }

  /**
   * densable `hook_failed`: `A8e` is this post handler; then `xBt` then
   * `uBt`. Unique English: `ignored its signal ${n} times in a row: a
   * runaway plugin in the hooks worker`.
   */
  private noteHookFailed(message: WorkerReply): void {
    const plugin = message.plugin
    if (typeof plugin !== 'string' || plugin === '') return
    // densable `A8e` — worker already posted; do not re-emit hookFailed.
    const report = fillUnappliedRewriteEffect({
      plugin,
      environmentId: message.environmentId,
      event: message.event,
      reason: message.reason,
      effect: message.effect,
      hasOverrun: message.hasOverrun,
      skip: message.skip,
    })
    noteHookSkipFirst(report)
    // densable `uBt` — skip.kind === 'unapplied' does not taint the job.
    const applied = message.skip?.kind !== 'unapplied'
    for (const job of this.inFlight.values()) {
      if (
        applied &&
        job.environments.some(
          environmentId => this.names.get(environmentId) === plugin,
        )
      ) {
        job.failed.add(plugin)
      }
    }
    if (!message.hasOverrun) return
    const count = (this.overruns.get(plugin) ?? 0) + 1
    this.overruns.set(plugin, count)
    if (count >= HOOKS_WORKER_OVERRUN_CAP) {
      // #429: attribute the runaway culprit so worker replacement isolates it
      // rather than unloading other healthy plugins (e.g. large-interface mods).
      this.culpritPlugin = plugin
      this.markDied(
        `${plugin} ignored its signal ${count} times in a row: a runaway plugin in the hooks worker`,
      )
    }
  }

  private rejectAll(
    pending: Map<
      string | number,
      { reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> }
    >,
    reason: string,
  ): void {
    for (const job of pending.values()) {
      if (job.timer !== undefined) clearTimeout(job.timer)
      job.reject(new Error(reason))
    }
    pending.clear()
  }

  private drainInFlight(reason: string): void {
    for (const job of this.inFlight.values()) {
      job.abort.abort(new Error(reason))
      job.reject(new Error(reason))
      if (job.streamPull) {
        const pull = job.streamPull
        job.streamPull = undefined
        pull.reject(new Error(reason))
      }
      if (job.openedNextStreams) {
        for (const gen of job.openedNextStreams.values()) {
          void Promise.resolve(gen.return(undefined)).catch(() => undefined)
        }
        job.openedNextStreams.clear()
      }
    }
    this.inFlight.clear()
  }

  private terminateWorker(): Promise<number> {
    if (this.workerExited) {
      return Promise.resolve(this.workerExitCode)
    }
    if (!this.terminatePromise) {
      this.terminatePromise = Promise.race([
        Promise.resolve(this.worker.terminate()).catch(
          () => this.workerExitCode,
        ),
        new Promise<number>(resolve =>
          this.worker.once('exit', code => resolve(code)),
        ),
      ])
    }
    return this.terminatePromise
  }

  private markDied(reason: string): void {
    if (this.died !== undefined) return
    this.died = reason
    this.unregisterCleanup?.()
    this.unregisterCleanup = undefined
    this.drainInFlight(reason)
    this.overruns.clear()
    const deadPlugins = [...this.names.keys()]
    this.names.clear()
    for (const pluginName of deadPlugins) {
      setSessionAwakeHold(pluginName, false)
    }
    this.rejectAll(this.pendingCalls, reason)
    this.rejectAll(this.pendingPresses, reason)
    this.rejectAll(this.pendingBuilds, reason)
    this.rejectAll(this.pendingResolves, reason)
    this.rejectAll(this.pendingFlushes, reason)
    this.rejectAll(this.loads, reason)
    for (const entry of this.pendingHostAborts.values()) {
      entry.ac.abort(new Error(reason))
    }
    this.pendingHostAborts.clear()
    for (const ac of this.openingHostStreamAborts.values()) {
      ac.abort(new Error(reason))
    }
    this.openingHostStreamAborts.clear()
    this.closingHostStreams.clear()
    for (const [streamKey, entry] of this.openHostStreams) {
      this.openHostStreams.delete(streamKey)
      entry.ac.abort(new Error(reason))
      if (typeof entry.iter.return === 'function') {
        void Promise.resolve(entry.iter.return(undefined)).catch(() => {})
      }
    }
    for (const [spawnId, iter] of fhState().activeProcessSpawns) {
      fhState().activeProcessSpawns.delete(spawnId)
      if (typeof iter.return === 'function') {
        void Promise.resolve(iter.return({ code: null, signal: null })).catch(
          () => {},
        )
      }
    }
    void closeAllHeldProcesses('unload')
    for (const port of this.ports.values()) port.close()
    this.ports.clear()
    // Terminate runaway/dead worker threads so they never leak or keep the event loop alive
    void this.terminateWorker()
  }

  private post(frame: Record<string, unknown>, transfer?: MessagePort[]): void {
    if (this.died !== undefined) return
    assertHookValueDepth(frame, MAX_HOOK_VM_DEPTH)
    if (transfer && transfer.length > 0)
      this.worker.postMessage(frame, transfer)
    else this.worker.postMessage(frame)
  }

  load(plugin: FunctionHookPlugin): Promise<WorkerReply> {
    if (this.died !== undefined) return Promise.reject(new Error(this.died))
    const channel = new MessageChannel()
    this.ports.get(plugin.name)?.close()
    this.names.set(plugin.name, plugin.name)
    this.ports.set(plugin.name, channel.port1)
    channel.port1.start()
    channel.port1.on('message', (raw: unknown) => {
      this.runInOwnerSession(() => {
        const message = isEventRecord(raw) ? raw : undefined
        if (!message) return
        if (message.type === 'op_abort') {
          const abortId =
            typeof message.abortId === 'string' ? message.abortId : undefined
          if (abortId) {
            const abortEntry = this.pendingHostAborts.get(abortId)
            this.pendingHostAborts.delete(abortId)
            abortEntry?.ac.abort(
              new Error(String(message.reason ?? 'op aborted')),
            )
          }
          if (typeof message.opId === 'number') {
            const streamKey = `${plugin.name}:${message.opId}`
            const entry = this.openHostStreams.get(streamKey)
            if (entry) {
              entry.ac.abort(new Error(String(message.reason ?? 'op aborted')))
            }
            const openingAc = this.openingHostStreamAborts.get(streamKey)
            if (openingAc) {
              openingAc.abort(new Error(String(message.reason ?? 'op aborted')))
            }
          }
          return
        }
        if (message.type === 'op_close') {
          if (typeof message.opId === 'number') {
            const streamKey = `${plugin.name}:${message.opId}`
            const entry = this.openHostStreams.get(streamKey)
            this.openHostStreams.delete(streamKey)
            if (entry) {
              entry.ac.abort(new Error('stream closed'))
              if (typeof entry.iter.return === 'function') {
                void Promise.resolve(entry.iter.return(undefined)).catch(
                  () => {},
                )
              }
            } else if (this.openingHostStreamAborts.has(streamKey)) {
              this.closingHostStreams.add(streamKey)
              this.openingHostStreamAborts
                .get(streamKey)
                ?.abort(new Error('stream closed'))
            }
          }
          return
        }
        if (message.type === 'op_pull') {
          const opId = message.opId
          const streamKey = `${plugin.name}:${String(opId)}`
          const openMeta = isEventRecord(message.open)
            ? message.open
            : undefined
          const runPull = async (): Promise<void> => {
            let entry = this.openHostStreams.get(streamKey)
            if (!entry) {
              if (!openMeta) {
                channel.port1.postMessage({
                  type: 'op_error',
                  opId,
                  error: 'no host stream is open for this opId',
                })
                return
              }
              const ac = new AbortController()
              const rawArgs = Array.isArray(openMeta.args)
                ? [...openMeta.args]
                : []
              if (rawArgs.length > 0 && isEventRecord(rawArgs[0])) {
                rawArgs[0] = { ...rawArgs[0], signal: ac.signal }
              }
              const registration =
                typeof openMeta.registration === 'number'
                  ? openMeta.registration
                  : undefined
              const forwardedOrigin = Array.isArray(openMeta.hookOrigin)
                ? (openMeta.hookOrigin as readonly HookOriginEntry[])
                : registration !== undefined
                  ? ([{ plugin: plugin.name, registration }] as const)
                  : undefined
              const rawServing = isEventRecord(openMeta.serving)
                ? openMeta.serving
                : undefined
              const forwardedServing: HookServingContext | undefined =
                rawServing !== undefined
                  ? {
                      ...(typeof rawServing.cwd === 'string' && {
                        cwd: rawServing.cwd,
                      }),
                      ...(typeof rawServing.turnHeld === 'string' && {
                        turnHeld: rawServing.turnHeld,
                      }),
                      ...(Array.isArray(rawServing.listedMedia) && {
                        listedMedia:
                          rawServing.listedMedia as readonly string[],
                      }),
                      ...(typeof rawServing.isPersonInitiated === 'boolean' && {
                        isPersonInitiated: rawServing.isPersonInitiated,
                      }),
                      ...(typeof rawServing.isDispatchingValue ===
                        'boolean' && {
                        isDispatching: () =>
                          rawServing.isDispatchingValue === true,
                      }),
                    }
                  : undefined
              const openOp = () =>
                handleHostOp(String(openMeta.op ?? ''), rawArgs, plugin.name)
              const openWithServing = () =>
                forwardedServing !== undefined
                  ? activeHookServingAls.run(forwardedServing, openOp)
                  : openOp()
              this.openingHostStreamAborts.set(streamKey, ac)
              let opened: unknown
              try {
                opened = await (forwardedOrigin !== undefined
                  ? activeHookOriginAls.run(forwardedOrigin, openWithServing)
                  : openWithServing())
              } finally {
                this.openingHostStreamAborts.delete(streamKey)
              }
              const closedDuringOpen =
                this.closingHostStreams.delete(streamKey) ||
                this.died !== undefined ||
                !this.names.has(plugin.name)
              if (
                opened === null ||
                typeof opened !== 'object' ||
                !(Symbol.asyncIterator in (opened as object))
              ) {
                if (closedDuringOpen) return
                channel.port1.postMessage({
                  type: 'op_result',
                  opId,
                  value: { done: true, value: opened },
                })
                return
              }
              const iter = (opened as AsyncIterable<unknown>)[
                Symbol.asyncIterator
              ]()
              if (closedDuringOpen) {
                ac.abort(new Error('stream closed'))
                if (typeof iter.return === 'function') {
                  void Promise.resolve(iter.return(undefined)).catch(() => {})
                }
                return
              }
              entry = { iter, ac }
              this.openHostStreams.set(streamKey, entry)
            }
            const step = await entry.iter.next()
            if (step.done === true) {
              this.openHostStreams.delete(streamKey)
            }
            try {
              channel.port1.postMessage({
                type: 'op_result',
                opId,
                value: { done: step.done === true, value: step.value },
              })
            } catch (cloneErr) {
              this.openHostStreams.delete(streamKey)
              entry.ac.abort()
              if (typeof entry.iter.return === 'function') {
                void Promise.resolve(entry.iter.return(undefined)).catch(
                  () => {},
                )
              }
              channel.port1.postMessage({
                type: 'op_error',
                opId,
                error: `a chunk that is not plain data: ${
                  cloneErr instanceof Error
                    ? cloneErr.message
                    : String(cloneErr)
                }`,
              })
            }
          }
          void runPull().catch(err => {
            this.closingHostStreams.delete(streamKey)
            this.openingHostStreamAborts.delete(streamKey)
            const failedEntry = this.openHostStreams.get(streamKey)
            this.openHostStreams.delete(streamKey)
            if (failedEntry) {
              failedEntry.ac.abort(
                err instanceof Error ? err : new Error(String(err)),
              )
              if (typeof failedEntry.iter.return === 'function') {
                void Promise.resolve(failedEntry.iter.return(undefined)).catch(
                  () => {},
                )
              }
            }
            channel.port1.postMessage({
              type: 'op_error',
              opId,
              error: err instanceof Error ? err.message : String(err),
            })
          })
          return
        }
        if (message.type !== 'op') return
        const registration =
          typeof message.registration === 'number'
            ? message.registration
            : undefined
        const forwardedOrigin = Array.isArray(message.hookOrigin)
          ? (message.hookOrigin as readonly HookOriginEntry[])
          : registration !== undefined
            ? ([{ plugin: plugin.name, registration }] as const)
            : undefined
        const rawServing = isEventRecord(message.serving)
          ? message.serving
          : undefined
        const forwardedServing: HookServingContext | undefined =
          rawServing !== undefined
            ? {
                ...(typeof rawServing.cwd === 'string' && {
                  cwd: rawServing.cwd,
                }),
                ...(typeof rawServing.turnHeld === 'string' && {
                  turnHeld: rawServing.turnHeld,
                }),
                ...(Array.isArray(rawServing.listedMedia) && {
                  listedMedia: rawServing.listedMedia as readonly string[],
                }),
                ...(typeof rawServing.isPersonInitiated === 'boolean' && {
                  isPersonInitiated: rawServing.isPersonInitiated,
                }),
                ...(typeof rawServing.isDispatchingValue === 'boolean' && {
                  isDispatching: () => rawServing.isDispatchingValue === true,
                }),
              }
            : undefined
        const rawArgs = Array.isArray(message.args) ? [...message.args] : []
        let abortIdForCleanup: string | undefined
        if (
          rawArgs.length > 0 &&
          isEventRecord(rawArgs[0]) &&
          typeof rawArgs[0].abortId === 'string'
        ) {
          const abortId = rawArgs[0].abortId
          abortIdForCleanup = abortId
          const ac = new AbortController()
          this.pendingHostAborts.set(abortId, {
            ac,
            environmentId: plugin.name,
          })
          const { abortId: _dropped, ...rest } = rawArgs[0]
          rawArgs[0] = { ...rest, signal: ac.signal }
        }
        const runOp = () =>
          handleHostOp(String(message.op ?? ''), rawArgs, plugin.name)
        const runWithServing = () =>
          forwardedServing !== undefined
            ? activeHookServingAls.run(forwardedServing, runOp)
            : runOp()
        const pending =
          forwardedOrigin !== undefined
            ? activeHookOriginAls.run(forwardedOrigin, runWithServing)
            : runWithServing()
        void pending.then(
          value => {
            if (abortIdForCleanup) {
              this.pendingHostAborts.delete(abortIdForCleanup)
            }
            channel.port1.postMessage({
              type: 'op_result',
              opId: message.opId,
              value,
            })
          },
          err => {
            if (abortIdForCleanup) {
              this.pendingHostAborts.delete(abortIdForCleanup)
            }
            channel.port1.postMessage({
              type: 'op_error',
              opId: message.opId,
              error: err instanceof Error ? err.message : String(err),
            })
          },
        )
      })
    })
    return new Promise((resolve, reject) => {
      this.loads.set(plugin.name, { resolve, reject })
      this.post(
        {
          type: 'load',
          environmentId: plugin.name,
          args: plugin,
          port: channel.port2,
        },
        [channel.port2],
      )
    })
  }

  hasEnvironment(name: string): boolean {
    return this.names.has(name)
  }

  unload(name: string): void {
    const plugin = this.names.get(name)
    if (plugin !== undefined) this.overruns.delete(plugin)
    this.names.delete(name)
    setSessionAwakeHold(name, false)
    for (const [abortId, entry] of this.pendingHostAborts) {
      if (entry.environmentId === name) {
        this.pendingHostAborts.delete(abortId)
        entry.ac.abort(new Error('environment unloaded'))
      }
    }
    for (const [streamKey, ac] of this.openingHostStreamAborts) {
      if (streamKey.startsWith(`${name}:`)) {
        this.openingHostStreamAborts.delete(streamKey)
        this.closingHostStreams.add(streamKey)
        ac.abort(new Error('environment unloaded'))
      }
    }
    for (const [streamKey, entry] of this.openHostStreams) {
      if (streamKey.startsWith(`${name}:`)) {
        this.openHostStreams.delete(streamKey)
        entry.ac.abort(new Error('environment unloaded'))
        if (typeof entry.iter.return === 'function') {
          void Promise.resolve(entry.iter.return(undefined)).catch(() => {})
        }
      }
    }
    this.ports.get(name)?.close()
    this.ports.delete(name)
    this.post({ type: 'unload', environmentId: name })
  }

  dispatch(
    event: string,
    payload: Record<string, unknown>,
    environments: string[],
    tail: FunctionHookTail,
    only?: string,
    callOptions?: {
      origin?: HookCallOrigin
      hookOrigin?: readonly HookOriginEntry[]
      floors?: readonly HopFloor[]
    },
  ): Promise<WorkerReply> {
    if (this.died !== undefined) return Promise.reject(new Error(this.died))
    const id = ++this.nextId
    const abort = new AbortController()
    return new Promise((resolve, reject) => {
      this.inFlight.set(id, {
        resolve,
        reject,
        abort,
        tail,
        environments,
        failed: new Set(),
      })
      this.post({
        type: 'dispatch',
        id,
        event,
        payload: enrichDispatchPayload(event, payload),
        environments,
        only,
        ...(callOptions?.origin !== undefined && {
          origin: callOptions.origin,
        }),
        ...(callOptions?.hookOrigin !== undefined && {
          hookOrigin: callOptions.hookOrigin,
        }),
        ...(callOptions?.floors !== undefined && {
          floors: callOptions.floors,
        }),
      })
    })
  }

  engineCreate(
    payload: Record<string, unknown>,
    environments: string[],
  ): Promise<WorkerReply> {
    if (this.died !== undefined) return Promise.reject(new Error(this.died))
    const id = ++this.nextId
    const abort = new AbortController()
    return new Promise((resolve, reject) => {
      this.inFlight.set(id, {
        resolve,
        reject,
        abort,
        environments,
        failed: new Set(),
      })
      this.post({
        type: 'engine_create',
        id,
        payload,
        environments,
      })
    })
  }

  async *stream<TChunk, TReturn = unknown>(
    event: string,
    payload: Record<string, unknown>,
    environments: string[],
    openNextStream: (
      arg: Record<string, unknown>,
    ) => AsyncGenerator<unknown, unknown, unknown>,
    only?: string,
  ): AsyncGenerator<TChunk, TReturn, unknown> {
    if (this.died !== undefined) throw new Error(this.died)
    const id = ++this.nextId
    const abort = new AbortController()
    const openedNextStreams = new Map<
      number,
      AsyncGenerator<unknown, unknown, unknown>
    >()
    const job: PendingJob = {
      resolve: () => {},
      reject: () => {},
      abort,
      isStream: true,
      openNextStream,
      openedNextStreams,
      environments,
      failed: new Set(),
    }
    this.inFlight.set(id, job)
    this.post({
      type: 'dispatch_stream',
      id,
      event,
      payload,
      environments,
      only,
      hasTail: true,
    })
    let finished = false
    try {
      while (true) {
        if (this.died !== undefined) throw new Error(this.died)
        const step = await new Promise<{ done: boolean; value: unknown }>(
          (resolve, reject) => {
            job.streamPull = { resolve, reject }
            this.post({ type: 'stream_pull', id })
          },
        )
        if (step.done) {
          finished = true
          return step.value as TReturn
        }
        yield step.value as TChunk
      }
    } finally {
      this.inFlight.delete(id)
      if (!finished && this.died === undefined) {
        this.post({ type: 'stream_close', id })
      }
      for (const gen of openedNextStreams.values()) {
        void Promise.resolve(gen.return(undefined)).catch(() => undefined)
      }
      openedNextStreams.clear()
    }
  }

  build(
    environmentId: string,
    table: unknown,
    suppressed?: unknown,
  ): Promise<WorkerReply> {
    if (this.died !== undefined) return Promise.reject(new Error(this.died))
    return new Promise((resolve, reject) => {
      this.pendingBuilds.set(environmentId, { resolve, reject })
      this.post({ type: 'build', environmentId, table, suppressed })
    })
  }

  resolveTables(
    environmentId: string,
    requests: unknown,
  ): Promise<WorkerReply> {
    if (this.died !== undefined) return Promise.reject(new Error(this.died))
    const resolveId = ++this.resolveCounter
    return new Promise((resolve, reject) => {
      this.pendingResolves.set(resolveId, { resolve, reject })
      this.post({ type: 'resolve', resolveId, environmentId, requests })
    })
  }

  callInterface(
    environmentId: string,
    call: { name: string; method: string; args?: unknown[] },
    callers: unknown[] = [],
    options?: {
      stream?: number
      provided?: unknown
      hookOrigin?: readonly HookOriginEntry[]
      signal?: AbortSignal
    },
  ): Promise<WorkerReply> {
    if (this.died !== undefined) return Promise.reject(new Error(this.died))
    const callId = ++this.callCounter
    const signal = options?.signal
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (this.died === undefined) {
          this.post({
            type: 'call_abort',
            callId,
            environmentId,
            reason:
              signal?.reason instanceof Error
                ? signal.reason.message
                : String(signal?.reason ?? 'call aborted'),
          })
        }
      }
      this.pendingCalls.set(callId, {
        resolve: reply => {
          signal?.removeEventListener('abort', onAbort)
          resolve(reply)
        },
        reject: err => {
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        },
      })
      try {
        this.post({
          type: 'call',
          callId,
          environmentId,
          call,
          callers,
          ...(options?.stream !== undefined ? { stream: options.stream } : {}),
          ...(options?.provided !== undefined
            ? { provided: options.provided }
            : {}),
          ...(options?.hookOrigin !== undefined
            ? { hookOrigin: options.hookOrigin }
            : {}),
        })
      } catch (err) {
        this.pendingCalls.delete(callId)
        signal?.removeEventListener('abort', onAbort)
        reject(
          new Error(
            `$.${call.name}.${call.method}: arguments are not plain data: ${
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

  sendDialogClients(site: string, clients: unknown): void {
    if (this.died !== undefined) return
    this.post({ type: 'dialog_clients', site, clients })
  }

  /**
   * Official 2.1.334 (`aLo`, #195): pull a streaming noun (`async function*`)
   * across worker IPC using positive `stream` pull IDs and negative `-stream`
   * close frames so an AsyncGenerator is never cloned over MessagePort.
   */
  async *callInterfaceStream<TChunk = unknown, TReturn = unknown>(
    environmentId: string,
    call: { name: string; method: string; args?: unknown[] },
    callers: unknown[] = [],
    options?: {
      provided?: unknown
      hookOrigin?: readonly HookOriginEntry[]
      signal?: AbortSignal
    },
  ): AsyncGenerator<TChunk, TReturn, unknown> {
    const streamId = ++this.callCounter
    let opened = false
    let finished = false
    try {
      while (true) {
        if (options?.signal?.aborted) {
          throw new Error(`$.${call.name}.${call.method}: aborted`)
        }
        const reply = await this.callInterface(
          environmentId,
          opened ? { name: call.name, method: call.method, args: [] } : call,
          callers,
          {
            stream: streamId,
            ...(!opened && options?.provided !== undefined
              ? { provided: options.provided }
              : {}),
            ...(options?.hookOrigin !== undefined
              ? { hookOrigin: options.hookOrigin }
              : {}),
            ...(options?.signal !== undefined
              ? { signal: options.signal }
              : {}),
          },
        )
        opened = true
        const step = isEventRecord(reply.value)
          ? { done: reply.value.done === true, value: reply.value.value }
          : { done: true, value: reply.value }
        if (step.done) {
          finished = true
          return step.value as TReturn
        }
        yield step.value as TChunk
      }
    } finally {
      if (opened && !finished && this.died === undefined) {
        void this.callInterface(
          environmentId,
          { name: call.name, method: call.method, args: [] },
          callers,
          { stream: -streamId },
        ).catch(() => {})
      }
    }
  }

  press(
    environmentId: string,
    handle: unknown,
    event: unknown,
  ): Promise<WorkerReply> {
    if (this.died !== undefined) return Promise.reject(new Error(this.died))
    const pressId = ++this.pressCounter
    // densable host `obt`: Mme timeout with
    // `ui.press: ${name} did not answer within ${Mme}ms`.
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pendingPresses.delete(pressId)) return
        reject(
          new Error(
            `ui.press: ${environmentId} did not answer within ${PRESS_ANSWER_MS}ms`,
          ),
        )
      }, PRESS_ANSWER_MS)
      timer.unref?.()
      this.pendingPresses.set(pressId, { resolve, reject, timer })
      try {
        this.post({ type: 'press', pressId, environmentId, handle, e: event })
      } catch (err) {
        clearTimeout(timer)
        this.pendingPresses.delete(pressId)
        reject(
          new Error(
            `ui.press: the press is not plain data: ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        )
      }
    })
  }

  releasePresses(environmentId: string, handles: unknown[]): void {
    if (handles.length === 0 || this.died !== undefined) return
    this.post({ type: 'press_release', environmentId, handles })
  }

  flush(timeoutMs: number = WORKER_FLUSH_TIMEOUT_MS): Promise<number> {
    if (this.died !== undefined) return Promise.reject(new Error(this.died))
    const flushId = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pendingFlushes.delete(flushId)) return
        reject(new Error(`hooks worker flush timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      this.pendingFlushes.set(flushId, { resolve, reject, timer })
      try {
        this.post({ type: 'flush', flushId })
      } catch (err) {
        clearTimeout(timer)
        this.pendingFlushes.delete(flushId)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  abortOp(opId: number, reason?: string): void {
    this.post({ type: 'op_abort', opId, reason })
  }

  dispatchStream(
    event: string,
    payload: Record<string, unknown>,
  ): Promise<number> {
    if (this.died !== undefined) return Promise.reject(new Error(this.died))
    const id = ++this.nextId
    this.post({
      type: 'dispatch_stream',
      id,
      event,
      payload: enrichDispatchPayload(event, payload),
    })
    return Promise.resolve(id)
  }

  pullStream(id: number): void {
    this.post({ type: 'stream_pull', id })
  }

  stop(): Promise<number> {
    const reason = 'hooks worker stopped'
    if (this.died === undefined) this.died = reason
    this.unregisterCleanup?.()
    this.unregisterCleanup = undefined
    this.drainInFlight(reason)
    this.overruns.clear()
    const livePlugins = [...this.names.keys()]
    this.names.clear()
    for (const pluginName of livePlugins) {
      setSessionAwakeHold(pluginName, false)
    }
    this.rejectAll(this.pendingCalls, reason)
    this.rejectAll(this.pendingPresses, reason)
    this.rejectAll(this.pendingBuilds, reason)
    this.rejectAll(this.pendingResolves, reason)
    this.rejectAll(this.pendingFlushes, reason)
    this.rejectAll(this.loads, reason)
    for (const entry of this.pendingHostAborts.values()) {
      entry.ac.abort(new Error(reason))
    }
    this.pendingHostAborts.clear()
    for (const ac of this.openingHostStreamAborts.values()) {
      ac.abort(new Error(reason))
    }
    this.openingHostStreamAborts.clear()
    this.closingHostStreams.clear()
    for (const [streamKey, entry] of this.openHostStreams) {
      this.openHostStreams.delete(streamKey)
      entry.ac.abort(new Error(reason))
      if (typeof entry.iter.return === 'function') {
        void Promise.resolve(entry.iter.return(undefined)).catch(() => {})
      }
    }
    for (const [spawnId, iter] of fhState().activeProcessSpawns) {
      fhState().activeProcessSpawns.delete(spawnId)
      if (typeof iter.return === 'function') {
        void Promise.resolve(iter.return({ code: null, signal: null })).catch(
          () => {},
        )
      }
    }
    void closeAllHeldProcesses('unload')
    for (const port of this.ports.values()) port.close()
    this.ports.clear()
    return this.terminateWorker()
  }
}

export function beginFunctionHooksWorkerReplacement(): () => void {
  const state = fhState()
  if (state.workerReplacementPromise === undefined) {
    state.workerReplacementPromise = new Promise<void>(resolve => {
      state.resolveWorkerReplacement = resolve
    })
  }
  return () => {
    const resolve = state.resolveWorkerReplacement
    state.workerReplacementPromise = undefined
    state.resolveWorkerReplacement = undefined
    resolve?.()
  }
}

async function ensureFunctionHooksWorker(): Promise<FunctionHooksWorkerClientLike> {
  const state = fhState()
  if (!state.functionHooksWorker)
    state.functionHooksWorker = new FunctionHooksWorkerClient()
  return state.functionHooksWorker
}

export async function stopFunctionHooksWorker(): Promise<void> {
  fhState().workerOwnsDispatch = false
  const worker = fhState().functionHooksWorker
  fhState().functionHooksWorker = null
  if (worker) await worker.stop()
}

export function unloadModule(name: string): void {
  forgetPluginOwnedMcpServers(name)
  fhState().loadedModules = fhState().loadedModules.map(mod =>
    mod.name === name
      ? { ...mod, status: 'unloaded', hooks: [], patterns: [] }
      : mod,
  )
  for (const key of [...fhState().pluginState.keys()]) {
    if (key.startsWith(`${name}\0`)) fhState().pluginState.delete(key)
  }
  for (const key of [...fhState().pluginAgents.keys()]) {
    if (key.startsWith(`${name}:`)) fhState().pluginAgents.delete(key)
  }
  for (const [agentId, caller] of [...fhState().pluginSpawnCallers.entries()]) {
    if (caller === name) fhState().pluginSpawnCallers.delete(agentId)
  }
  dropPluginAgentDefinitions(name)
  forgetPluginCommands(name)
  const previousServerKey = forgetPluginRegisteredTools(name)
  if (previousServerKey !== undefined) {
    void awaitPluginToolSessionUnmount([previousServerKey])
  }
  for (const key of [...fhState().pluginStore.keys()]) {
    if (key.startsWith(`${name}\0`)) fhState().pluginStore.delete(key)
  }
  forgetPluginSessionAuthHandles(name)
  themeClearOnUnload(name)
  closeCallStreamsForEnvironment(name)
  void closeHeldProcessesForEnvironment(name)
  setSessionAwakeHold(name, false)
  fhState().ownedTables.delete(name)
  fhState().resolvedTables.delete(name)
  fhState().resolvedByKey.delete(name)
  fhState().finalizedEnvironments.delete(name)
}

/**
 * Official 2.1.333 (#164) `Ci()` — fire `session.end` for all loaded mods
 * when Claude Code restarts itself (e.g. on `/tui`), with `reason: 'other'`.
 */
export async function dispatchPluginSessionEndForRelaunch(options?: {
  sessionId?: string
  signal?: AbortSignal
}): Promise<void> {
  const mods = fhState().loadedModules.filter(m => m.status === 'live')
  if (mods.length === 0) return
  if (!hasMatchingFunctionHook('session.end', { reason: 'other' }, mods)) return
  let sessionId = options?.sessionId
  if (sessionId === undefined) {
    try {
      const { getSessionId } = await import('../../../bootstrap/state.js')
      sessionId = getSessionId()
    } catch {
      sessionId = ''
    }
  }
  const boundMs = 5000
  const timeoutSignal = AbortSignal.timeout(boundMs)
  const signal = options?.signal
    ? AbortSignal.any([timeoutSignal, options.signal])
    : timeoutSignal
  try {
    await runFunctionHookChain(
      'session.end',
      {
        reason: 'other',
        sessionId,
        resume: { id: sessionId },
      },
      async () => ({ sessionId }),
      undefined,
      undefined,
      { signal },
    )
  } catch (err) {
    logForDebugging(
      `session.end (other): ${err instanceof Error ? err.message : String(err)}`,
      { level: 'warn' },
    )
  }
}

/**
 * Official 2.1.333 (#164) `Ci({ module, cut, isTurnedOff })` — fire
 * `session.end` with `reason: 'unload'` scoped to a single mod when its plugin
 * is turned off or uninstalled.
 */
export async function dispatchPluginSessionEndForUnload(
  name: string,
  options?: {
    sessionId?: string
    signal?: AbortSignal
    isTurnedOff?: () => boolean
  },
): Promise<void> {
  const mod = fhState().loadedModules.find(item => item.name === name)
  if (!mod || mod.status === 'unloaded') return
  if (options?.isTurnedOff?.() === false) return
  if (!hasMatchingFunctionHook('session.end', { reason: 'unload' }, [mod])) {
    return
  }
  let sessionId = options?.sessionId
  if (sessionId === undefined) {
    try {
      const { getSessionId } = await import('../../../bootstrap/state.js')
      sessionId = getSessionId()
    } catch {
      sessionId = ''
    }
  }
  const boundMs = 5000
  const timeoutSignal = AbortSignal.timeout(boundMs)
  const signal = options?.signal
    ? AbortSignal.any([timeoutSignal, options.signal])
    : timeoutSignal
  try {
    await runFunctionHookChain(
      'session.end',
      {
        reason: 'unload',
        sessionId,
        resume: { id: sessionId },
      },
      async () => ({ sessionId }),
      name,
      undefined,
      { signal },
    )
  } catch (err) {
    logForDebugging(
      `session.end (unload): ${err instanceof Error ? err.message : String(err)}`,
      { level: 'warn' },
    )
  }
}

/**
 * densable retire(): mark retiring, wait out in-flight calls, then unload.
 * Official 2.1.333 (#164): when `reason === 'unload'` (plugin turned off or
 * uninstalled), deliver `session.end` with `{ reason: 'unload' }` to the mod
 * before tearing down its state.
 */
export async function retireFunctionHooksModule(
  name: string,
  options?: {
    reason?: 'unload' | 'reload'
    sessionId?: string
    signal?: AbortSignal
    isTurnedOff?: () => boolean
  },
): Promise<void> {
  const mod = fhState().loadedModules.find(item => item.name === name)
  if (!mod || mod.status === 'unloaded') return
  if (options?.reason === 'unload') {
    await dispatchPluginSessionEndForUnload(name, {
      sessionId: options.sessionId,
      signal: options.signal,
      isTurnedOff: options.isTurnedOff,
    })
  }
  fhState().loadedModules = fhState().loadedModules.map(item =>
    item.name === name ? { ...item, status: 'retiring' } : item,
  )
  const retireWorker = fhState().functionHooksWorker
  if (retireWorker) {
    retireWorker.unload(name)
  }
  if ((fhState().inFlightByModule.get(name) ?? 0) === 0) unloadModule(name)
}

const leftoverShipped = new Map<
  string,
  { register: (...args: unknown[]) => unknown }
>()

const leftoverScans = new Map<string, unknown>()

/**
 * densable Vo — `builtin:${name}/${ue}` with ue = REGISTER_FILE.
 * Never export minify `Vo`.
 */
function leftoverVo(name: string): string {
  return `builtin:${name}/${REGISTER_FILE}`
}

/**
 * densable Lh — folder overlay `{path:folder, modulePath:join(folder,ue)}`,
 * else `{path:Ai, modulePath:Vo(name)}`. Never export minify `Lh`.
 */
export function leftoverLh(
  name: string,
  hooks: LeftoverHooksModule,
): { path: string; modulePath: string } {
  return 'folder' in hooks
    ? { path: hooks.folder, modulePath: join(hooks.folder, REGISTER_FILE) }
    : { path: BUILTIN_MARKETPLACE_NAME, modulePath: leftoverVo(name) }
}

/** densable Ne — registerScan / register keyed by leftoverVo. Never export minify `Ne`. */
const leftoverNe = {
  registerScan(name: string, scan: unknown): void {
    leftoverScans.set(name, scan)
  },
  register(
    name: string,
    shipped: { register: (...args: unknown[]) => unknown },
  ): void {
    leftoverShipped.set(name, shipped)
  },
  scan(name: string): unknown {
    return leftoverScans.get(name)
  },
  source(name: string): unknown {
    return leftoverShipped.get(name)
  },
}

function leftoverIsStandaloneExecutable(): boolean {
  return (
    typeof Bun !== 'undefined' &&
    (Bun as { isStandaloneExecutable?: boolean }).isStandaloneExecutable ===
      true
  )
}

/** densable Bt — freeze string files from the scan payload. */
function leftoverBt(payload: unknown): Readonly<Record<string, string>> {
  const files =
    payload !== null && typeof payload === 'object' && 'files' in payload
      ? (payload as { files?: unknown }).files
      : undefined
  const entries =
    files !== null && typeof files === 'object'
      ? Object.entries(files as Record<string, unknown>)
      : []
  return Object.freeze(
    Object.fromEntries(
      entries.filter(([, value]) => typeof value === 'string'),
    ),
  ) as Readonly<Record<string, string>>
}

/** densable Ht — `{module, scan:Ut, files:Bt}`. Never export minify `Ht`. */
function leftoverHt(
  module: { register: (...args: unknown[]) => unknown },
  payload: unknown,
  dir: string,
): {
  module: { register: (...args: unknown[]) => unknown }
  scan: unknown
  files: Readonly<Record<string, string>>
} {
  return {
    module,
    scan: leftoverUt(payload, dir),
    files: leftoverBt(payload),
  }
}

/** densable Ut — scan.hooks + scan.calls arrays, else throw. */
function leftoverUt(payload: unknown, dir: string): unknown {
  const scan =
    payload !== null && typeof payload === 'object' && 'scan' in payload
      ? (payload as { scan?: unknown }).scan
      : undefined
  if (
    scan !== null &&
    typeof scan === 'object' &&
    Array.isArray((scan as { hooks?: unknown }).hooks) &&
    Array.isArray((scan as { calls?: unknown }).calls) &&
    ((scan as { nextTo?: unknown }).nextTo === undefined ||
      Array.isArray((scan as { nextTo?: unknown }).nextTo))
  ) {
    return scan
  }
  throw new Error(`the build carried no hooks module scan for ${dir}`)
}

/**
 * densable FU(dir, module, scan) — SEA `Nu()?Ht:{module,folder}`.
 * Return is Ht | `{module,folder}` only — never `{shipped}`.
 * Never export minify `FU`.
 */
export function leftoverFu(
  dir: string,
  module: { register: (...args: unknown[]) => unknown },
  scan: () => unknown,
):
  | {
      module: { register: (...args: unknown[]) => unknown }
      scan: unknown
      files: Readonly<Record<string, string>>
    }
  | {
      module: { register: (...args: unknown[]) => unknown }
      folder: string
    } {
  return leftoverIsStandaloneExecutable()
    ? leftoverHt(module, scan(), dir)
    : { module, folder: dir }
}

/**
 * densable uS — Ne keyed by leftoverVo; scan vs shipped if/else.
 * Never export minify `uS`.
 */
export function leftoverUs(plugin: {
  name: string
  hooksModule?:
    | LeftoverHooksModule
    | { shipped: { register: (...args: unknown[]) => unknown } }
}): void {
  const hooks = plugin.hooksModule
  if (hooks === undefined) return
  const vo = leftoverVo(plugin.name)
  if ('scan' in hooks) leftoverNe.registerScan(vo, hooks.scan)
  else if ('shipped' in hooks) leftoverNe.register(vo, hooks.shipped)
}

const BUILTIN_MARKETPLACE_NAME = 'builtin'

let cachedBuiltinPluginsMod:
  | typeof import('../../../plugins/builtinPlugins.js')
  | undefined
let cachedSettingsMod: typeof import('../../settings/settings.js') | undefined
let cachedPluginOptionsStorageMod:
  | typeof import('../pluginOptionsStorage.js')
  | undefined

function getBuiltinPluginsModSync():
  | typeof import('../../../plugins/builtinPlugins.js')
  | undefined {
  if (cachedBuiltinPluginsMod !== undefined) return cachedBuiltinPluginsMod
  try {
    cachedBuiltinPluginsMod =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../../plugins/builtinPlugins.js') as typeof import('../../../plugins/builtinPlugins.js')
    return cachedBuiltinPluginsMod
  } catch {
    return undefined
  }
}

function getSettingsModSync():
  | typeof import('../../settings/settings.js')
  | undefined {
  if (cachedSettingsMod !== undefined) return cachedSettingsMod
  try {
    cachedSettingsMod =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../settings/settings.js') as typeof import('../../settings/settings.js')
    return cachedSettingsMod
  } catch {
    return undefined
  }
}

function getPluginOptionsStorageModSync():
  | typeof import('../pluginOptionsStorage.js')
  | undefined {
  if (cachedPluginOptionsStorageMod !== undefined) {
    return cachedPluginOptionsStorageMod
  }
  try {
    cachedPluginOptionsStorageMod =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../pluginOptionsStorage.js') as typeof import('../pluginOptionsStorage.js')
    return cachedPluginOptionsStorageMod
  } catch {
    return undefined
  }
}

async function warmLazyRuntimeModules(): Promise<void> {
  if (cachedBuiltinPluginsMod === undefined) {
    try {
      cachedBuiltinPluginsMod = await import(
        '../../../plugins/builtinPlugins.js'
      )
    } catch {
      // optional in isolated tests
    }
  }
  if (cachedSettingsMod === undefined) {
    try {
      cachedSettingsMod = await import('../../settings/settings.js')
    } catch {
      // optional in isolated tests
    }
  }
  if (cachedPluginOptionsStorageMod === undefined) {
    try {
      cachedPluginOptionsStorageMod = await import('../pluginOptionsStorage.js')
    } catch {
      // optional in isolated tests
    }
  }
}

/** densable Ne.scan / Ne.source / Lh after uS. leftover PZ still holds hooksModule. */
export function leftoverBuiltinHooksModule(
  name: string,
): LeftoverHooksModule | undefined {
  try {
    const hooks =
      getBuiltinPluginsModSync()?.getBuiltinPluginDefinition(name)?.hooksModule
    if (hooks !== undefined && !('shipped' in hooks)) {
      return hooks
    }
  } catch {
    // builtinPlugins optional during standalone tests
  }
  return undefined
}

/**
 * Load every plugin that ships `hooks/register.ts`.
 *
 * The file runs in a vm context with no host globals. Relative imports stay
 * inside the plugin root. A bare specifier is refused. `register` is called
 * with `on` and an empty options object. `on` records the pattern and
 * returns `{ catch() {} }`. The hook function is not called. A module that
 * fails to load or whose `on()` rejects is skipped. Each load reads the
 * file again, so a later load sees edits.
 */
function readPluginManifestDefaults(
  pluginPath: string,
): Record<string, unknown> {
  if (pluginPath === '' || pluginPath === BUILTIN_MARKETPLACE_NAME) return {}
  for (const candidate of [
    join(pluginPath, '.claude-plugin', 'plugin.json'),
    join(pluginPath, 'plugin.json'),
  ]) {
    try {
      if (!existsSync(candidate)) continue
      const parsed: unknown = JSON.parse(readFileSync(candidate, 'utf8'))
      if (!isEventRecord(parsed) || !isEventRecord(parsed.userConfig)) continue
      const defaults: Record<string, unknown> = {}
      for (const [key, spec] of Object.entries(parsed.userConfig)) {
        if (isEventRecord(spec) && spec.default !== undefined) {
          defaults[key] = spec.default
        }
      }
      return defaults
    } catch {
      // ignore malformed/missing manifest
    }
  }
  return {}
}

function readAgentsMdSettingsOptions(): Record<string, unknown> {
  try {
    const getInitialSettings = getSettingsModSync()?.getInitialSettings
    const merged = mergeSettings(
      (getInitialSettings?.() ?? {}) as Record<string, unknown>,
    )
    return {
      ...(typeof merged.projectInstructions === 'string' && {
        projectInstructions: merged.projectInstructions,
      }),
      ...(typeof merged.instructionFiles === 'string' && {
        instructionFiles: merged.instructionFiles,
      }),
    }
  } catch {
    return mergeSettings({})
  }
}

function resolveEffectivePluginOptions(
  plugin: FunctionHookPlugin,
): Record<string, unknown> {
  const defaults = readPluginManifestDefaults(plugin.path)
  let fromStorage: Record<string, unknown> = {}
  if (typeof plugin.source === 'string' && plugin.source !== '') {
    try {
      const loadPluginOptions =
        getPluginOptionsStorageModSync()?.loadPluginOptions
      fromStorage = loadPluginOptions
        ? { ...loadPluginOptions(plugin.source) }
        : {}
    } catch {
      fromStorage = {}
    }
  }
  const isAgentsMd =
    plugin.name === 'builtin:cc-plugin-agents-md' ||
    plugin.name === 'cc-plugin-agents-md' ||
    plugin.name === 'builtin:agents-md' ||
    plugin.name === 'agents-md' ||
    plugin.source === `cc-plugin-agents-md@${BUILTIN_MARKETPLACE_NAME}` ||
    plugin.source === `agents-md@${BUILTIN_MARKETPLACE_NAME}`
  const agentsMdOpts = isAgentsMd ? readAgentsMdSettingsOptions() : {}
  return {
    ...defaults,
    ...agentsMdOpts,
    ...fromStorage,
    ...(plugin.options ?? {}),
  }
}

async function admitUserPluginIfAllowed(
  plugin: FunctionHookPlugin,
  judges: readonly LoadedFunctionHooksModule[],
): Promise<boolean> {
  if (plugin.tier !== 'user') return true
  // Official 2.1.328 (#546): block user-tier mods when org/host managed policy
  // enables `allowManagedModsOnly`, unless the plugin is explicitly enabled by
  // managed policy. Fail CLOSED if policy evaluation throws.
  try {
    const [{ isAllowManagedModsOnlyEffective }, { getSettingsForSource }] =
      await Promise.all([
        import('../pluginPolicy.js'),
        import('../../settings/settings.js'),
      ])
    const policySettings = getSettingsForSource('policySettings') as Record<
      string,
      unknown
    > | null
    if (isAllowManagedModsOnlyEffective(policySettings)) {
      const enabledPlugins = policySettings?.enabledPlugins as
        | Record<string, unknown>
        | undefined
      const enabledByPolicy =
        enabledPlugins?.[plugin.name] === true ||
        (Array.isArray(policySettings?.prependPlugins) &&
          policySettings.prependPlugins.includes(plugin.name)) ||
        (Array.isArray(policySettings?.appendPlugins) &&
          policySettings.appendPlugins.includes(plugin.name))
      if (!enabledByPolicy) {
        logForDebugging(
          `mods are limited to your organization's by policy (allowManagedModsOnly); ${plugin.name} was not loaded`,
          { level: 'warn' },
        )
        return false
      }
    }
  } catch (err) {
    logForDebugging(
      `allowManagedModsOnly policy check failed for ${plugin.name}; failing closed: ${describeThrown(err)}`,
      { level: 'error' },
    )
    return false
  }
  const activeJudges = judges.filter(
    mod => mod.tier !== 'user' && mod.status !== 'unloaded',
  )
  // densable leftover plugin.register still runs core when judges=0.
  let scannedEvents: string[] = []
  if (plugin.path !== '' && plugin.path !== BUILTIN_MARKETPLACE_NAME) {
    try {
      const src = readFileSync(join(plugin.path, REGISTER_FILE), 'utf8')
      scannedEvents = scanFunctionHookSource(src).patterns
    } catch {
      scannedEvents = []
    }
  }
  const shown: Record<string, unknown> = {
    name: plugin.name,
    tier: 'user',
    root: plugin.path,
    provenance: plugin.source ?? plugin.name,
    uses: { events: scannedEvents, calls: [] },
  }
  const prevLoaded = fhState().loadedModules
  const prevWorkerOwns = fhState().workerOwnsDispatch
  fhState().loadedModules = [...activeJudges]
  fhState().workerOwnsDispatch = activeJudges.some(mod => mod.native !== true)
  try {
    const verdict = await runPluginRegister(shown, plugin.name)
    if (verdict !== undefined && !('allow' in verdict)) {
      logForDebugging(`${plugin.name}: ${pluginRegisterRefusedLine(verdict)}`, {
        level: 'warn',
      })
      return false
    }
    return true
  } finally {
    fhState().loadedModules = prevLoaded
    fhState().workerOwnsDispatch = prevWorkerOwns
  }
}

export async function recordFunctionHookPlugins(
  plugins: readonly FunctionHookPlugin[],
): Promise<LoadedFunctionHooksModule[]> {
  const next: LoadedFunctionHooksModule[] = []
  for (const plugin of plugins) {
    if (
      !(await admitUserPluginIfAllowed(plugin, [
        ...fhState().loadedModules,
        ...next,
      ]))
    ) {
      continue
    }
    const recorded = await recordRegisterPatterns(plugin)
    if (recorded !== null) next.push(recorded)
  }
  return next
}

export async function loadFunctionHooksInProcess(
  plugins: readonly FunctionHookPlugin[],
): Promise<LoadedFunctionHooksModule[]> {
  const recorded = await recordFunctionHookPlugins(plugins)
  const ownedByWorker = fhState().workerOwnsDispatch
  // densable worker load is per-plugin; merge so {only} isolation still
  // sees every live module (not last-write-wins).
  const byName = new Map(
    fhState()
      .loadedModules.filter(mod => mod.status !== 'unloaded')
      .map(mod => [mod.name, mod] as const),
  )
  for (const mod of recorded) byName.set(mod.name, mod)
  replaceLoadedFunctionHooksModules([...byName.values()])
  fhState().workerOwnsDispatch = ownedByWorker
  return recorded
}

/**
 * densable default is a worker. `CLAUDE_CODE_HOOKS_SAME_THREAD` keeps the
 * modules in this process. The worker holds the hook functions; this
 * process keeps the patterns so `cLo` and dispatch can see them.
 */
export async function loadFunctionHooksModules(
  plugins: readonly FunctionHookPlugin[],
): Promise<void> {
  await warmLazyRuntimeModules()
  if (process.env.CLAUDE_CODE_HOOKS_SAME_THREAD) {
    await stopFunctionHooksWorker()
    // Nuclear clear first (removeMcpServer for prior Xj mounts), then load —
    // loadFunctionHooksInProcess registers tools into the live host; clearing
    // after would drop those new mounts. Await unmount so async print hosts
    // finish before re-register; pending-removal also skips densable r_o.
    const removedKeys = setLoadedFunctionHooksModules([])
    await awaitPluginToolSessionUnmount(removedKeys)
    replaceLoadedFunctionHooksModules(await loadFunctionHooksInProcess(plugins))
    return
  }
  const maxRespawnAttempts = 2
  const excludedPlugins = new Set<string>()
  let loaded: LoadedFunctionHooksModule[] = []
  let loadedAnyWorkerPlugin = false

  for (let attempt = 0; attempt <= maxRespawnAttempts; attempt++) {
    loaded = []
    loadedAnyWorkerPlugin = false
    let worker: FunctionHooksWorkerClientLike | null = null
    let workerDiedDuringPass = false

    for (const plugin of plugins) {
      if (excludedPlugins.has(plugin.name)) continue
      if (!(await admitUserPluginIfAllowed(plugin, loaded))) {
        continue
      }
      const withOptions: FunctionHookPlugin = {
        ...plugin,
        options: resolveEffectivePluginOptions(plugin),
      }
      if (resolveNativeBuiltinHooksModule(withOptions) !== undefined) {
        const recorded = await recordRegisterPatterns(withOptions)
        if (recorded !== null) loaded.push(recorded)
        continue
      }
      if (!worker) {
        worker = await ensureFunctionHooksWorker()
        if (worker.died !== undefined) {
          await stopFunctionHooksWorker()
          worker = await ensureFunctionHooksWorker()
        }
      }
      let reply: WorkerReply
      try {
        reply = await worker.load(withOptions)
      } catch (err) {
        // #429 (SEA tJ/sxt): if the worker died mid-load, abandon this pass
        // without unloading innocent plugins and respawn with any culprit
        // excluded; if the worker is alive, only skip the failing plugin.
        if (worker.died !== undefined) {
          const culpritName = worker.culpritPlugin
          const diedReason = worker.died
          if (culpritName !== undefined) {
            excludedPlugins.add(culpritName)
            const culpritInfo = plugins.find(p => p.name === culpritName)
            reportHeadlessInlineModStderr(
              {
                name: culpritName,
                source: culpritInfo?.source,
              },
              `${culpritName} was unloaded: it crashed the hooks worker (${diedReason})`,
            )
          } else {
            reportHeadlessInlineModStderr(
              { name: plugin.name, source: plugin.source },
              `the hooks worker crashed during load (${diedReason})`,
            )
          }
          await stopFunctionHooksWorker()
          workerDiedDuringPass = true
          break
        }
        const loadErrMsg = err instanceof Error ? err.message : String(err)
        logForDebugging(
          `hooks module ${plugin.name} failed to load: ${loadErrMsg}`,
          { level: 'error' },
        )
        reportHeadlessInlineModStderr(
          { name: plugin.name, source: plugin.source },
          `hooks module did not load: ${loadErrMsg}`,
        )
        excludedPlugins.add(plugin.name)
        continue
      }
      loadedAnyWorkerPlugin = true
      const registered = Array.isArray(reply.registered) ? reply.registered : []
      const computedPluginVersion = computePluginVersion(plugin)
      for (const mod of registered.filter(isWorkerModule)) {
        loaded.push({
          name: mod.name,
          root: mod.root,
          patterns: mod.patterns,
          hooks: mod.hooks.map(hook => ({
            pattern: hook.pattern,
            matcher: hook.matcher,
            hook: () => undefined,
          })),
          ...(Array.isArray(
            (mod as { surfaceModules?: unknown }).surfaceModules,
          ) && {
            surfaceModules: (
              mod as unknown as { surfaceModules: SurfaceModuleScan[] }
            ).surfaceModules,
          }),
          ...(plugin.source !== undefined && {
            pluginStorageId: plugin.source,
          }),
          ...(computedPluginVersion !== undefined && {
            pluginVersion: computedPluginVersion,
          }),
          ...(plugin.link !== undefined && { link: plugin.link }),
          ...(plugin.tier !== undefined && { tier: plugin.tier }),
          ...(plugin.tier === 'prepend' && { isManaged: true }),
        })
      }
    }

    if (!workerDiedDuringPass) break
    if (attempt === maxRespawnAttempts) {
      logForDebugging(
        'hooks worker died repeatedly during load; remaining worker plugins skipped',
        { level: 'error' },
      )
    }
  }
  // densable reload: retire modules that disappeared so Xj.forget +
  // removeMcpServer run (replace alone left orphan MCP mounts model-visible).
  const nextNames = new Set(loaded.map(mod => mod.name))
  const removed = fhState()
    .loadedModules.filter(
      mod => mod.status !== 'unloaded' && !nextNames.has(mod.name),
    )
    .map(mod => mod.name)
  for (const name of removed) {
    forgetPluginOwnedMcpServers(name)
    await retireFunctionHooksModule(name)
  }
  replaceLoadedFunctionHooksModules(loaded)
  fhState().workerOwnsDispatch = loadedAnyWorkerPlugin
}

function isWorkerModule(value: unknown): value is WorkerModule {
  if (!isEventRecord(value)) return false
  return typeof value.name === 'string' && Array.isArray(value.patterns)
}

function insidePluginRoot(root: string, file: string): boolean {
  const fromRoot = relative(root, file)
  return (
    fromRoot === '' ||
    (!fromRoot.startsWith(`..${sep}`) &&
      fromRoot !== '..' &&
      !isAbsolute(fromRoot))
  )
}

function isRealPathWithinPluginRoot(
  root: string,
  realRoot: string,
  file: string,
): string | undefined {
  if (!insidePluginRoot(root, file)) return undefined
  let realFile: string
  try {
    realFile = realpathSync(file)
  } catch {
    return undefined
  }
  if (!insidePluginRoot(realRoot, realFile)) return undefined
  return realFile
}

function resolveRelativePluginFile(
  root: string,
  realRoot: string,
  referrerFile: string,
  specifier: string,
  pluginName: string,
): { file: string; realFile: string } {
  const base = resolve(dirname(referrerFile), specifier)
  const candidates: string[] = [base]
  if (base.endsWith('.js')) {
    candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`)
  } else if (base.endsWith('.mjs')) {
    candidates.push(`${base.slice(0, -4)}.mts`)
  } else if (!/\.[a-z0-9]+$/i.test(base)) {
    candidates.push(
      `${base}.ts`,
      `${base}.js`,
      `${base}.mjs`,
      join(base, 'index.ts'),
      join(base, 'index.js'),
    )
  }
  for (const candidate of candidates) {
    if (!insidePluginRoot(root, candidate)) {
      throw new Error(`${pluginName}: import leaves the plugin`)
    }
    if (!existsSync(candidate)) continue
    const realFile = isRealPathWithinPluginRoot(root, realRoot, candidate)
    if (realFile === undefined) {
      throw new Error(`${pluginName}: import leaves the plugin`)
    }
    return { file: candidate, realFile }
  }
  if (!insidePluginRoot(root, base)) {
    throw new Error(`${pluginName}: import leaves the plugin`)
  }
  throw new Error(`${pluginName}: cannot resolve ${specifier}`)
}

function toHostError(err: unknown): Error {
  if (err instanceof Error) return err
  if (
    err !== null &&
    typeof err === 'object' &&
    'message' in err &&
    typeof (err as { message?: unknown }).message === 'string'
  ) {
    const out = new Error((err as { message: string }).message)
    const name = (err as { name?: unknown }).name
    if (typeof name === 'string' && name !== '') out.name = name
    const stack = (err as { stack?: unknown }).stack
    if (typeof stack === 'string' && stack !== '') out.stack = stack
    return out
  }
  return new Error(String(err))
}

type RegisterVmMembrane = {
  wrapToVm: (value: unknown) => unknown
  unwrapFromVm: (value: unknown) => unknown
  wrapOn: (
    hostOn: (
      pattern: unknown,
      matcherOrHook?: unknown,
      maybeHook?: unknown,
    ) => { catch: (handler: unknown) => void },
  ) => unknown
}

/**
 * Create a VM-realm membrane inside `context` so host functions (`on`, `$`,
 * `next`), host objects (`options`, `event`), and host `Error` instances never
 * cross into untrusted plugin code with host `.constructor` (`Function`) access.
 */
function createRegisterVmMembrane(context: Context): RegisterVmMembrane {
  const vmSignalToHost = new WeakMap<object, unknown>()
  const vmFnToHost = new WeakMap<Function, (...args: unknown[]) => unknown>()
  const vmToHostSnapshot = new WeakMap<
    object,
    { host: unknown; entries: Array<[string, unknown]> }
  >()
  let wrapToVmRef: (value: unknown) => unknown = v => v
  let isVmFnRef: (value: unknown) => boolean = () => false

  const isUnmodifiedSnapshot = (
    obj: object,
    snapshot: { host: unknown; entries: Array<[string, unknown]> },
  ): boolean => {
    const keys = Object.keys(obj)
    if (keys.length !== snapshot.entries.length) return false
    const rec = obj as Record<string, unknown>
    for (let i = 0; i < snapshot.entries.length; i += 1) {
      const [k, v] = snapshot.entries[i]!
      if (keys[i] !== k || rec[k] !== v) return false
    }
    return true
  }

  const wrapVmCallbackForHost = (
    fn: Function,
  ): ((...args: unknown[]) => unknown) => {
    const cached = vmFnToHost.get(fn)
    if (cached) return cached
    const bridged = (...callArgs: unknown[]): unknown => {
      try {
        const vmArgs: unknown[] = []
        for (let i = 0; i < callArgs.length; i += 1) {
          vmArgs.push(wrapToVmRef(callArgs[i]))
        }
        const res = Reflect.apply(fn, undefined, vmArgs)
        if (
          res !== null &&
          (typeof res === 'object' || typeof res === 'function') &&
          typeof (res as PromiseLike<unknown>).then === 'function'
        ) {
          return Promise.resolve(res).then(
            val => unwrapFromVm(val),
            err => {
              throw toHostError(err)
            },
          )
        }
        return unwrapFromVm(res)
      } catch (err) {
        throw toHostError(err)
      }
    }
    vmFnToHost.set(fn, bridged)
    return bridged
  }

  const unwrapInner = (
    value: unknown,
    seen: WeakMap<object, unknown>,
    depth: number,
  ): unknown => {
    if (
      depth > 32 ||
      value === null ||
      (typeof value !== 'object' && typeof value !== 'function')
    ) {
      return value
    }
    if (typeof value === 'function') {
      return isVmFnRef(value) ? wrapVmCallbackForHost(value) : value
    }
    const obj = value as object
    if (vmSignalToHost.has(obj)) return vmSignalToHost.get(obj)
    const snap = vmToHostSnapshot.get(obj)
    if (snap !== undefined && isUnmodifiedSnapshot(obj, snap)) {
      return snap.host
    }
    if (seen.has(obj)) return seen.get(obj)
    if (Array.isArray(value)) {
      const copy: unknown[] = []
      seen.set(obj, copy)
      for (let i = 0; i < value.length; i += 1) {
        copy.push(unwrapInner(value[i], seen, depth + 1))
      }
      return copy
    }
    const rec = value as Record<string, unknown>
    const keys = Object.keys(rec)
    const proto = Object.getPrototypeOf(value)
    const unwrappedProps: Array<[string, unknown]> = []
    let changed = false
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i]!
      const orig = rec[k]
      const next = unwrapInner(orig, seen, depth + 1)
      if (next !== orig) changed = true
      unwrappedProps.push([k, next])
    }
    if (!changed) return value
    const copy: Record<string, unknown> =
      proto === null ? (Object.create(null) as Record<string, unknown>) : {}
    seen.set(obj, copy)
    for (let i = 0; i < unwrappedProps.length; i += 1) {
      const [k, v] = unwrappedProps[i]!
      copy[k] = v
    }
    if (proto === null) {
      const syms = Object.getOwnPropertySymbols(value)
      for (let i = 0; i < syms.length; i += 1) {
        const s = syms[i]!
        const desc = Object.getOwnPropertyDescriptor(value, s)
        if (!desc || !desc.enumerable) continue
        ;(copy as Record<symbol, unknown>)[s] = (
          value as Record<symbol, unknown>
        )[s]
      }
    }
    return copy
  }

  const unwrapFromVm = (value: unknown): unknown =>
    unwrapInner(value, new WeakMap(), 0)

  const recordSignal = (vmObj: object, hostObj: unknown): void => {
    vmSignalToHost.set(vmObj, hostObj)
  }

  const recordSnapshot = (
    vmObj: object,
    hostObj: unknown,
    entries: Array<[string, unknown]>,
  ): void => {
    vmToHostSnapshot.set(vmObj, { host: hostObj, entries })
  }

  const getSuppressedInfo = (
    value: unknown,
  ): { noun: string; by: string } | undefined =>
    getSuppressedInterfaceMeta(value)

  const formatSuppressedMsg = (
    noun: string,
    prop: string,
    by: string,
  ): string => suppressedRemovedMessage(`${noun}.${prop}`, by)

  const builder = runInContext(
    `((unwrapArg, recSignal, recSnap, getSuppressed, suppressedMsg, suppressedSkipList) => {
      const _Object = Object
      const _Array = Array
      const _Function = Function
      const _Error = Error
      const _Promise = Promise
      const _WeakMap = WeakMap
      const _Reflect = Reflect
      const _Symbol = Symbol
      const _Date = Date
      const _RegExp = RegExp
      const _Map = Map
      const _Set = Set
      const _Proxy = Proxy
      const _Uint8Array = Uint8Array
      const _ArrayBuffer = ArrayBuffer
      const _toString = _Object.prototype.toString
      const suppressedSkip = new _Set()
      for (let i = 0; i < suppressedSkipList.length; i += 1) {
        suppressedSkip.add(suppressedSkipList[i])
      }

      const wrapErr = err => {
        const msg =
          err && typeof err === 'object' && 'message' in err
            ? String(err.message)
            : String(err)
        const wrapped = new _Error(msg)
        if (
          err &&
          typeof err === 'object' &&
          typeof err.name === 'string' &&
          err.name !== '' &&
          err.name !== 'Error'
        ) {
          try { wrapped.name = err.name } catch {}
        }
        return wrapped
      }

      const wrapValue = (v, seen = new _WeakMap(), receiver = undefined, depth = 0) => {
        if (depth > 32) return undefined
        if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return v
        if (typeof v === 'function') {
          if (v instanceof _Function) return v
          if (seen.has(v)) return seen.get(v)
          const fn = function(...args) {
            try {
              const hostArgs = []
              for (let i = 0; i < args.length; i += 1) hostArgs.push(unwrapArg(args[i]))
              const res = _Reflect.apply(v, receiver, hostArgs)
              if (
                res !== null &&
                (typeof res === 'object' || typeof res === 'function') &&
                typeof res.then === 'function'
              ) {
                return _Promise.resolve(res).then(
                  val => wrapValue(val, new _WeakMap(), undefined, 0),
                  err => { throw wrapErr(err) },
                )
              }
              return wrapValue(res, new _WeakMap(), undefined, 0)
            } catch (err) {
              throw wrapErr(err)
            }
          }
          seen.set(v, fn)
          const keys = _Object.keys(v)
          for (let i = 0; i < keys.length; i += 1) {
            const k = keys[i]
            try {
              fn[k] = wrapValue(v[k], seen, v, depth + 1)
            } catch {}
          }
          return fn
        }
        if (_Array.isArray(v)) {
          if (v instanceof _Array) return v
          if (seen.has(v)) return seen.get(v)
          const out = []
          seen.set(v, out)
          for (let i = 0; i < v.length; i += 1) {
            out.push(wrapValue(v[i], seen, undefined, depth + 1))
          }
          return out
        }
        const suppressed = getSuppressed(v)
        if (suppressed !== undefined) {
          if (seen.has(v)) return seen.get(v)
          const noun = String(suppressed.noun)
          const by = String(suppressed.by)
          const empty = _Object.freeze(_Object.create(null))
          const proxy = new _Proxy(empty, {
            get(_target, prop) {
              if (typeof prop !== 'string' || suppressedSkip.has(prop)) {
                return undefined
              }
              const msg = String(suppressedMsg(noun, prop, by))
              return () => _Promise.reject(new _Error(msg))
            },
          })
          seen.set(v, proxy)
          return proxy
        }
        const proto = _Object.getPrototypeOf(v)
        if (v instanceof _Object) return v
        if (seen.has(v)) return seen.get(v)
        if (proto === null) {
          const out = _Object.create(null)
          seen.set(v, out)
          const keys = _Object.keys(v)
          const snapEntries = []
          for (let i = 0; i < keys.length; i += 1) {
            const k = keys[i]
            const desc = _Object.getOwnPropertyDescriptor(v, k)
            if (!desc) continue
            if (typeof desc.get === 'function' || typeof desc.set === 'function') {
              _Object.defineProperty(out, k, {
                enumerable: desc.enumerable,
                configurable: true,
                ...(desc.get ? { get: () => wrapValue(desc.get.call(v), new _WeakMap(), v, depth + 1) } : {}),
                ...(desc.set ? { set: val => { try { desc.set.call(v, unwrapArg(val)) } catch (e) { throw wrapErr(e) } } } : {}),
              })
            } else {
              const wrappedProp = wrapValue(desc.value, seen, v, depth + 1)
              out[k] = wrappedProp
              snapEntries.push([k, wrappedProp])
            }
          }
          const syms = _Object.getOwnPropertySymbols(v)
          for (let i = 0; i < syms.length; i += 1) {
            const s = syms[i]
            const desc = _Object.getOwnPropertyDescriptor(v, s)
            if (!desc || !desc.enumerable) continue
            if (typeof desc.get !== 'function' && typeof desc.set !== 'function') {
              out[s] = wrapValue(desc.value, seen, v, depth + 1)
            }
          }
          if (_Object.isFrozen(v)) _Object.freeze(out)
          if (snapEntries.length === keys.length && syms.length === 0) {
            recSnap(out, v, snapEntries)
          }
          return out
        }
        if (_ArrayBuffer.isView(v)) {
          const copy = new _Uint8Array(v.buffer, v.byteOffset, v.byteLength)
          const out = new _Uint8Array(copy.length)
          out.set(copy)
          seen.set(v, out)
          return out
        }
        const tag = _toString.call(v)
        if (tag === '[object Date]') return new _Date(v.getTime())
        if (tag === '[object RegExp]') return new _RegExp(v.source, v.flags)
        if (tag === '[object Error]' || tag === '[object DOMException]') return wrapErr(v)
        if (tag === '[object Map]') {
          const out = new _Map()
          seen.set(v, out)
          for (const [mk, mv] of v.entries()) {
            out.set(wrapValue(mk, seen, undefined, depth + 1), wrapValue(mv, seen, undefined, depth + 1))
          }
          return out
        }
        if (tag === '[object Set]') {
          const out = new _Set()
          seen.set(v, out)
          for (const sv of v.values()) {
            out.add(wrapValue(sv, seen, undefined, depth + 1))
          }
          return out
        }
        if (typeof v[_Symbol.asyncIterator] === 'function') {
          const getIter = () => v[_Symbol.asyncIterator]()
          let activeIter
          const ensureIter = () => {
            if (!activeIter) activeIter = typeof v.next === 'function' ? v : getIter()
            return activeIter
          }
          const iterObj = {
            [_Symbol.asyncIterator]() {
              return iterObj
            },
            next(...a) {
              return _Promise.resolve()
                .then(() => ensureIter().next(...a))
                .then(
                  step => wrapValue(step, new _WeakMap(), undefined, 0),
                  err => { throw wrapErr(err) },
                )
            },
            return(...a) {
              const it = ensureIter()
              if (typeof it.return !== 'function') {
                return _Promise.resolve({ done: true, value: undefined })
              }
              return _Promise.resolve()
                .then(() => it.return(...a))
                .then(
                  step => wrapValue(step, new _WeakMap(), undefined, 0),
                  err => { throw wrapErr(err) },
                )
            },
            throw(...a) {
              const it = ensureIter()
              if (typeof it.throw !== 'function') {
                return _Promise.reject(wrapErr(a[0]))
              }
              return _Promise.resolve()
                .then(() => it.throw(...a))
                .then(
                  step => wrapValue(step, new _WeakMap(), undefined, 0),
                  err => { throw wrapErr(err) },
                )
            },
          }
          if (v.result && typeof v.result.then === 'function') {
            const wrappedResult = _Promise.resolve(v.result).then(
              res => wrapValue(res, new _WeakMap(), undefined, 0),
              err => { throw wrapErr(err) },
            )
            wrappedResult.catch(() => {})
            _Object.defineProperty(iterObj, 'result', {
              value: wrappedResult,
              enumerable: true,
            })
          }
          seen.set(v, iterObj)
          return iterObj
        }
        if (typeof v.aborted === 'boolean' && typeof v.addEventListener === 'function') {
          const listenerMap = new _WeakMap()
          const normalizeOpts = opts => {
            if (typeof opts === 'boolean') return opts
            if (opts && typeof opts === 'object') {
              const clean = {}
              if ('once' in opts) clean.once = Boolean(opts.once)
              if ('capture' in opts) clean.capture = Boolean(opts.capture)
              if ('passive' in opts) clean.passive = Boolean(opts.passive)
              return clean
            }
            return undefined
          }
          const sig = {
            get aborted() { return Boolean(v.aborted) },
            get reason() { return wrapValue(v.reason, new _WeakMap(), undefined, 0) },
            addEventListener(type, listener, opts) {
              if (listener === null || listener === undefined) return
              if (
                typeof listener !== 'function' &&
                (typeof listener !== 'object' || typeof listener.handleEvent !== 'function')
              ) {
                return
              }
              const evType = String(type)
              let byType = listenerMap.get(listener)
              if (!byType) {
                byType = new _Map()
                listenerMap.set(listener, byType)
              }
              let wrapped = byType.get(evType)
              if (!wrapped) {
                wrapped = () => {
                  const vmEvent = { type: evType, target: sig, currentTarget: sig }
                  try {
                    if (typeof listener === 'function') {
                      _Reflect.apply(listener, sig, [vmEvent])
                    } else {
                      _Reflect.apply(listener.handleEvent, listener, [vmEvent])
                    }
                  } catch {}
                }
                byType.set(evType, wrapped)
              }
              try {
                v.addEventListener(evType, wrapped, normalizeOpts(opts))
              } catch (e) {
                throw wrapErr(e)
              }
            },
            removeEventListener(type, listener, opts) {
              if (listener === null || listener === undefined) return
              const evType = String(type)
              const byType = listenerMap.get(listener)
              const wrapped = byType ? byType.get(evType) : undefined
              if (!wrapped) return
              try {
                v.removeEventListener(evType, wrapped, normalizeOpts(opts))
              } catch (e) {
                throw wrapErr(e)
              }
            },
            throwIfAborted() {
              if (v.aborted) throw wrapErr(v.reason ?? new _Error('Aborted'))
            },
          }
          seen.set(v, sig)
          recSignal(sig, v)
          return sig
        }
        const out = {}
        seen.set(v, out)
        const keys = _Object.keys(v)
        const snapEntries = []
        for (let i = 0; i < keys.length; i += 1) {
          const k = keys[i]
          const desc = _Object.getOwnPropertyDescriptor(v, k)
          if (!desc) continue
          if (typeof desc.get === 'function' || typeof desc.set === 'function') {
            _Object.defineProperty(out, k, {
              enumerable: desc.enumerable,
              configurable: true,
              ...(desc.get ? { get: () => wrapValue(desc.get.call(v), new _WeakMap(), v, depth + 1) } : {}),
              ...(desc.set ? { set: val => { try { desc.set.call(v, unwrapArg(val)) } catch (e) { throw wrapErr(e) } } } : {}),
            })
          } else {
            const wrappedProp = wrapValue(desc.value, seen, v, depth + 1)
            out[k] = wrappedProp
            snapEntries.push([k, wrappedProp])
          }
        }
        if (snapEntries.length === keys.length) {
          recSnap(out, v, snapEntries)
        }
        return out
      }

      const wrapOn = hostOn => {
        const vmOn = function(pattern, matcherOrHook, maybeHook) {
          try {
            const handle = hostOn(pattern, matcherOrHook, maybeHook)
            const vmCatch = function(handler) {
              try {
                handle.catch(handler)
              } catch (err) {
                throw wrapErr(err)
              }
            }
            return _Object.freeze({ __proto__: null, catch: _Object.freeze(vmCatch) })
          } catch (err) {
            throw wrapErr(err)
          }
        }
        return _Object.freeze(vmOn)
      }

      return {
        wrapToVm: v => wrapValue(v),
        wrapOn,
        isVmFn: v => typeof v === 'function' && v instanceof _Function,
      }
    })`,
    context,
  ) as (
    unwrapArg: (value: unknown) => unknown,
    recSignal: (vmObj: object, hostObj: unknown) => void,
    recSnap: (
      vmObj: object,
      hostObj: unknown,
      entries: Array<[string, unknown]>,
    ) => void,
    getSuppressed: (value: unknown) => { noun: string; by: string } | undefined,
    suppressedMsg: (noun: string, prop: string, by: string) => string,
    suppressedSkipList: string[],
  ) => {
    wrapToVm: (value: unknown) => unknown
    wrapOn: RegisterVmMembrane['wrapOn']
    isVmFn: (value: unknown) => boolean
  }

  const built = builder(
    unwrapFromVm,
    recordSignal,
    recordSnapshot,
    getSuppressedInfo,
    formatSuppressedMsg,
    [...SUPPRESSED_PROXY_SKIP],
  )
  wrapToVmRef = built.wrapToVm
  isVmFnRef = built.isVmFn
  return {
    wrapToVm: built.wrapToVm,
    unwrapFromVm,
    wrapOn: built.wrapOn,
  }
}

function wrapVmHookHandler(
  membrane: RegisterVmMembrane,
  vmHandler: FunctionHookHandler,
): FunctionHookHandler {
  return (engine, value, next) => {
    try {
      const result = vmHandler(
        membrane.wrapToVm(engine) as Parameters<FunctionHookHandler>[0],
        membrane.wrapToVm(value) as Parameters<FunctionHookHandler>[1],
        membrane.wrapToVm(next) as Parameters<FunctionHookHandler>[2],
      )
      if (
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        typeof (result as PromiseLike<unknown>).then === 'function'
      ) {
        return Promise.resolve(result).then(
          val => membrane.unwrapFromVm(val),
          err => {
            throw toHostError(err)
          },
        )
      }
      return membrane.unwrapFromVm(result)
    } catch (err) {
      throw toHostError(err)
    }
  }
}

const REGISTER_EVALUATE_MS = 5000

export async function loadRegisterNamespace(
  plugin: FunctionHookPlugin,
  modulePath: string,
  options?: { forceCjsFallback?: boolean },
): Promise<{ namespace: { register?: unknown }; context: Context }> {
  const root = resolve(plugin.path)
  const realRoot = realpathSync(root)
  const resolvedEntry = resolve(modulePath)
  const realEntry = isRealPathWithinPluginRoot(root, realRoot, resolvedEntry)
  if (realEntry === undefined) {
    throw new Error(`${plugin.name}: hooks module leaves the plugin`)
  }

  const context = createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  })
  hardenVmIsolateContext(context)

  const makeVmError = runInContext(
    `((err) => {
      const _Error = Error
      const msg =
        err && typeof err === 'object' && 'message' in err
          ? String(err.message)
          : String(err)
      const out = new _Error(msg)
      if (
        err &&
        typeof err === 'object' &&
        typeof err.name === 'string' &&
        err.name !== '' &&
        err.name !== 'Error'
      ) {
        try { out.name = err.name } catch {}
      }
      return out
    })`,
    context,
  ) as (err: unknown) => Error

  const hasVmModules =
    options?.forceCjsFallback !== true &&
    typeof vm.SourceTextModule === 'function' &&
    typeof vm.SyntheticModule === 'function'

  if (hasVmModules) {
    const modules = new Map<string, SourceTextModule>()

    const link = async (
      specifier: string,
      referrer: { identifier: string },
    ) => {
      if (specifier === 'claude-code') {
        return claudeCodeModule(context, plugin.name)
      }
      if (!specifier.startsWith('.')) {
        throw new Error(`${plugin.name}: bare import ${specifier}`)
      }
      const { file, realFile } = resolveRelativePluginFile(
        root,
        realRoot,
        referrer.identifier,
        specifier,
        plugin.name,
      )
      return moduleFor(file, realFile)
    }

    const moduleFor = (file: string, realFile: string): SourceTextModule => {
      const cached = modules.get(realFile)
      if (cached) return cached
      let source = readFileSync(realFile, 'utf8')
      // Under Node.js with --experimental-vm-modules, strip TS syntax before
      // constructing vm.SourceTextModule.
      if (
        file.endsWith('.ts') ||
        file.endsWith('.tsx') ||
        file.endsWith('.jsx') ||
        file.endsWith('.mts')
      ) {
        source = transpilePluginSourceFast(source, file)
      }
      const created = new vm.SourceTextModule(source, {
        identifier: file,
        context,
        initializeImportMeta(meta) {
          meta.url = pathToFileURL(file).href
        },
        async importModuleDynamically(specifier, referrer) {
          try {
            const linked = await link(specifier, referrer)
            if (linked.status === 'unlinked') await linked.link(link)
            if (linked.status === 'linked') {
              await linked.evaluate({ timeout: REGISTER_EVALUATE_MS })
            }
            return linked
          } catch (err) {
            throw makeVmError(err)
          }
        },
      })
      modules.set(realFile, created)
      return created
    }

    const main = moduleFor(resolvedEntry, realEntry)
    await main.link(link)
    await main.evaluate({ timeout: REGISTER_EVALUATE_MS })
    return {
      namespace: main.namespace as { register?: unknown },
      context,
    }
  }

  // Node.js fallback (without --experimental-vm-modules): transpile ESM/TS to
  // CommonJS via runtime TypeScript and execute inside the hardened VM context
  // with a VM-realm require wrapper and bounded evaluation timeout.
  const ts = loadTypeScript()
  if (!ts) {
    throw new Error(
      `${plugin.name}: vm.SourceTextModule is unavailable and typescript fallback could not be loaded`,
    )
  }
  const claudeCodeExports = createClaudeCodeExports(context, plugin.name)
  const cjsModules = new Map<string, { exports: unknown }>()

  const makeModuleBox = runInContext(
    `(() => { const exports = {}; const module = { exports }; return { module, exports }; })`,
    context,
  ) as () => { module: { exports: unknown }; exports: unknown }

  const makeVmRequire = runInContext(
    `((resolveHost) => {
      const _Error = Error
      const req = specifier => {
        try {
          return resolveHost(specifier)
        } catch (err) {
          throw new _Error(
            err && typeof err === 'object' && 'message' in err
              ? String(err.message)
              : String(err),
          )
        }
      }
      return Object.freeze(req)
    })`,
    context,
  ) as (resolveHost: (specifier: unknown) => unknown) => unknown

  const cjsRunner = runInContext(
    `(() => {
      const _Object = Object
      const stack = []
      let seq = 0
      _Object.defineProperty(globalThis, '__claude_register_cjs_run__', {
        value: () => {
          const entry = stack.pop()
          if (entry !== undefined) entry.run()
        },
        enumerable: false,
        writable: false,
        configurable: false,
      })
      return {
        push: (fn, exp, req, mod, filename, dir) => {
          const id = ++seq
          stack.push({ id, run: () => fn(exp, req, mod, filename, dir) })
          return id
        },
        drop: id => {
          for (let i = stack.length - 1; i >= 0; i -= 1) {
            if (stack[i].id === id) {
              stack.splice(i, 1)
              break
            }
          }
        },
      }
    })()`,
    context,
  ) as {
    push: (
      fn: unknown,
      exp: unknown,
      req: unknown,
      mod: unknown,
      filename: string,
      dir: string,
    ) => number
    drop: (token: number) => void
  }

  const loadCjsFile = (file: string, realFile: string): unknown => {
    const existing = cjsModules.get(realFile)
    if (existing) return existing.exports
    const source = readFileSync(realFile, 'utf8')
    const transpiled = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
        jsxFactory: 'h',
        jsxFragmentFactory: 'Fragment',
        esModuleInterop: true,
        allowSyntheticDefaultImports: true,
      },
      reportDiagnostics: false,
    }).outputText

    const box = makeModuleBox()
    cjsModules.set(realFile, box.module)

    const vmRequire = makeVmRequire((specifier: unknown) => {
      if (typeof specifier !== 'string') {
        throw new Error(`${plugin.name}: import specifier must be a string`)
      }
      if (specifier === 'claude-code') return claudeCodeExports
      if (!specifier.startsWith('.')) {
        throw new Error(`${plugin.name}: bare import ${specifier}`)
      }
      const next = resolveRelativePluginFile(
        root,
        realRoot,
        file,
        specifier,
        plugin.name,
      )
      return loadCjsFile(next.file, next.realFile)
    })

    const wrapperScript = new Script(
      `(function(exports, require, module, __filename, __dirname) {\n${transpiled}\n})`,
      { filename: file },
    )
    const wrapperFn = wrapperScript.runInContext(context, {
      timeout: REGISTER_EVALUATE_MS,
    })
    const runScript = new Script('__claude_register_cjs_run__()', {
      filename: file,
    })
    const token = cjsRunner.push(
      wrapperFn,
      box.exports,
      vmRequire,
      box.module,
      file,
      dirname(file),
    )
    try {
      runScript.runInContext(context, { timeout: REGISTER_EVALUATE_MS })
    } finally {
      cjsRunner.drop(token)
    }
    return box.module.exports
  }

  const exportsVal = loadCjsFile(resolvedEntry, realEntry)
  const namespace =
    exportsVal !== null && typeof exportsVal === 'object'
      ? (exportsVal as { register?: unknown })
      : {}
  return { namespace, context }
}

class ScanNestingRefusal extends Error {
  line?: number
  constructor(message: string, line?: number) {
    super(message)
    this.name = 'ScanNestingRefusal'
    this.line = line
  }
}

/**
 * Official 2.1.333 (#303, #319): fast TypeScript syntax stripping via Bun's
 * native `Bun.Transpiler` when running under Bun (avoiding loading the full
 * ~10 MB `typescript` compiler into memory during mod startup), falling back
 * to `loadTypeScript()` on Node.js.
 */
export function transpilePluginSourceFast(
  source: string,
  fileName: string,
): string {
  const bunRuntime = (
    globalThis as {
      Bun?: {
        Transpiler?: new (opts: {
          loader: 'ts' | 'tsx' | 'js' | 'jsx'
          tsconfig?: {
            compilerOptions?: {
              jsx?: string
              jsxFactory?: string
              jsxFragmentFactory?: string
            }
          }
        }) => { transformSync(code: string): string }
      }
    }
  ).Bun
  if (bunRuntime?.Transpiler !== undefined) {
    try {
      const loader = fileName.endsWith('.tsx')
        ? 'tsx'
        : fileName.endsWith('.jsx')
          ? 'jsx'
          : fileName.endsWith('.ts') || fileName.endsWith('.mts')
            ? 'ts'
            : 'js'
      const transpiler = new bunRuntime.Transpiler({
        loader,
        tsconfig: {
          compilerOptions: {
            jsx: 'react',
            jsxFactory: 'h',
            jsxFragmentFactory: 'Fragment',
          },
        },
      })
      return transpiler.transformSync(source)
    } catch {
      // Fall through to TypeScript compiler if Bun.Transpiler fails on edge syntax
    }
  }
  const ts = loadTypeScript()
  if (ts) {
    return ts.transpileModule(source, {
      fileName,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
        jsxFactory: 'h',
        jsxFragmentFactory: 'Fragment',
      },
      reportDiagnostics: false,
    }).outputText
  }
  return source
}

const scanFunctionHookSourceCache = new Map<
  string,
  { ok: boolean; patterns: string[]; reason?: string }
>()

export function scanFunctionHookSource(
  source: string,
  filePath?: string,
): {
  ok: boolean
  patterns: string[]
  reason?: string
} {
  const cacheKey = `${filePath ?? ''}\0${source.length}\0${source}`
  const cached = scanFunctionHookSourceCache.get(cacheKey)
  if (cached !== undefined) {
    return {
      ok: cached.ok,
      patterns: [...cached.patterns],
      ...(cached.reason !== undefined ? { reason: cached.reason } : {}),
    }
  }
  const patterns: string[] = []
  try {
    const ts = loadTypeScript()
    if (!ts) throw new Error('typescript unavailable')
    const sf = ts.createSourceFile(
      filePath ?? 'hooks.ts',
      source,
      ts.ScriptTarget.Latest,
      true,
    )
    const stack: Array<{ node: import('typescript').Node; depth: number }> = [
      { node: sf, depth: 0 },
    ]
    while (stack.length > 0) {
      const current = stack.pop()!
      const isScope =
        ts.isFunctionDeclaration(current.node) ||
        ts.isFunctionExpression(current.node) ||
        ts.isArrowFunction(current.node) ||
        ts.isMethodDeclaration(current.node) ||
        ts.isBlock(current.node) ||
        ts.isForStatement(current.node) ||
        ts.isForInStatement(current.node) ||
        ts.isForOfStatement(current.node) ||
        ts.isWhileStatement(current.node) ||
        ts.isDoStatement(current.node) ||
        ts.isSwitchStatement(current.node) ||
        ts.isCatchClause(current.node)
      const nextDepth = isScope ? current.depth + 1 : current.depth
      if (nextDepth > MAX_SCAN_SCOPE_DEPTH) {
        const line =
          sf.getLineAndCharacterOfPosition(current.node.getStart(sf)).line + 1
        throw new ScanNestingRefusal(
          `code nested too deep to scan: more than ${MAX_SCAN_SCOPE_DEPTH} scopes (functions, blocks, loops) open inside one another`,
          line,
        )
      }
      if (
        ts.isCallExpression(current.node) &&
        ts.isIdentifier(current.node.expression) &&
        current.node.expression.text === 'on'
      ) {
        const firstArg = current.node.arguments[0]
        if (
          firstArg &&
          (ts.isStringLiteral(firstArg) ||
            ts.isNoSubstitutionTemplateLiteral(firstArg))
        ) {
          patterns.push(firstArg.text)
        }
      }
      ts.forEachChild(current.node, child => {
        stack.push({ node: child, depth: nextDepth })
      })
    }
  } catch (err) {
    if (err instanceof ScanNestingRefusal) {
      const baseMsg =
        err.line !== undefined
          ? `line ${err.line}: ${err.message}`
          : err.message
      return {
        ok: false,
        patterns: [],
        reason: filePath !== undefined ? `${filePath}: ${baseMsg}` : baseMsg,
      }
    }
    if (err instanceof RangeError) {
      const baseMsg = `code nested too deep to scan (the parser stopped: ${err.message})`
      return {
        ok: false,
        patterns: [],
        reason: filePath !== undefined ? `${filePath}: ${baseMsg}` : baseMsg,
      }
    }
    const re = /\bon\(\s*(['"`])([^'"`]+)\1/g
    let match: RegExpExecArray | null
    while ((match = re.exec(source)) !== null) {
      patterns.push(match[2]!)
    }
  }
  for (const pattern of patterns) {
    const parsed = parseFunctionHookPattern(pattern)
    if (!parsed.ok) {
      const bad = { ok: false, patterns, reason: parsed.reason }
      scanFunctionHookSourceCache.set(cacheKey, bad)
      return bad
    }
  }
  const good = { ok: true, patterns }
  if (scanFunctionHookSourceCache.size > 256) {
    scanFunctionHookSourceCache.clear()
  }
  scanFunctionHookSourceCache.set(cacheKey, good)
  return { ok: true, patterns: [...patterns] }
}

export function listBuiltinFunctionHookPlugins(): FunctionHookPlugin[] {
  const listed: FunctionHookPlugin[] = []
  try {
    const builtinPluginsMod = getBuiltinPluginsModSync()
    if (!builtinPluginsMod) return listed
    for (const enabled of builtinPluginsMod.getBuiltinPlugins().enabled) {
      const hooks = leftoverBuiltinHooksModule(enabled.name)
      if (hooks === undefined) continue
      const overlay = leftoverLh(enabled.name, hooks)
      const plugin: FunctionHookPlugin = {
        name: `builtin:${enabled.name}`,
        path: overlay.path,
        source: `${enabled.name}@${BUILTIN_MARKETPLACE_NAME}`,
        tier: enabled.name === 'cc-plugin-sec-default' ? 'prepend' : 'builtin',
      }
      const resolvedOpts = resolveEffectivePluginOptions(plugin)
      if (Object.keys(resolvedOpts).length > 0) {
        plugin.options = resolvedOpts
      }
      listed.push(plugin)
    }
  } catch {
    // builtinPlugins optional during standalone tests
  }
  return listed
}

function ensureGlobalHyperscriptHelpers(): void {
  const g = globalThis as Record<string, unknown>
  if (g.Fragment === undefined) {
    Object.defineProperty(g, 'Fragment', {
      value: GLOBAL_FRAGMENT_SYMBOL,
      writable: true,
      configurable: true,
      enumerable: false,
    })
  }
  if (g.h === undefined) {
    const hyperscript = (
      type: unknown,
      props: Record<string, unknown> | null | undefined,
      ...childList: unknown[]
    ) => {
      const rest = props ? { ...props } : {}
      const fromProps = rest.children
      delete rest.children
      const flatChildren = flattenUiResolveChildren(
        childList.length > 0 ? childList : fromProps,
      )
      if (typeof type === 'function') {
        const nextProps: Record<string, unknown> = { ...rest }
        if (flatChildren.length === 1) nextProps.children = flatChildren[0]
        else if (flatChildren.length > 1) nextProps.children = flatChildren
        return (type as (p: Record<string, unknown>) => unknown)(nextProps)
      }
      if (type === GLOBAL_FRAGMENT_SYMBOL) {
        return {
          type: 'Box',
          props: { flexDirection: 'column' },
          ...(flatChildren.length > 0 && { children: flatChildren }),
        }
      }
      const node: Record<string, unknown> = { type }
      if (Object.keys(rest).length > 0) node.props = rest
      if (flatChildren.length > 0) node.children = flatChildren
      return node
    }
    Object.defineProperty(g, 'h', {
      value: hyperscript,
      writable: true,
      configurable: true,
      enumerable: false,
    })
  }
}

/**
 * densable `rD(n)` — look up `hooksModule.module` for `@builtin` plugins so
 * built-in mods run natively in-process (both dev and standalone SEA).
 */
function resolveNativeBuiltinHooksModule(
  plugin: FunctionHookPlugin,
): { register: (...args: unknown[]) => unknown } | undefined {
  const suffix = `@${BUILTIN_MARKETPLACE_NAME}`
  if (plugin.source === undefined || !plugin.source.endsWith(suffix)) {
    return undefined
  }
  const rawName = plugin.source.slice(0, -suffix.length)
  try {
    const defHooks =
      getBuiltinPluginsModSync()?.getBuiltinPluginDefinition(
        rawName,
      )?.hooksModule
    if (
      defHooks !== undefined &&
      'module' in defHooks &&
      typeof defHooks.module?.register === 'function'
    ) {
      return defHooks.module
    }
  } catch {
    // builtinPlugins optional in isolated unit tests
  }
  const registeredHooks = leftoverBuiltinHooksModule(rawName)
  if (
    registeredHooks !== undefined &&
    'module' in registeredHooks &&
    typeof registeredHooks.module?.register === 'function'
  ) {
    return registeredHooks.module
  }
  return undefined
}

async function recordRegisterPatterns(
  plugin: FunctionHookPlugin,
): Promise<LoadedFunctionHooksModule | null> {
  await warmLazyRuntimeModules()
  const nativeModule = resolveNativeBuiltinHooksModule(plugin)
  let source = ''
  let scannedHooks: string[] | undefined
  let loaded: { register?: unknown }
  let vmContext: Context | undefined
  const registerFilePath =
    plugin.path !== '' && plugin.path !== BUILTIN_MARKETPLACE_NAME
      ? join(plugin.path, REGISTER_FILE)
      : undefined
  if (nativeModule !== undefined) {
    ensureGlobalHyperscriptHelpers()
    loaded = nativeModule
    if (registerFilePath !== undefined) {
      try {
        source = readFileSync(registerFilePath, 'utf8')
      } catch {
        source = ''
      }
    }
  } else {
    const modulePath = join(plugin.path, REGISTER_FILE)
    try {
      source = readFileSync(modulePath, 'utf8')
    } catch {
      return null
    }
    const scanned = scanFunctionHookSource(source, modulePath)
    if (!scanned.ok) {
      logForDebugging(
        `Failed to scan function hooks module ${modulePath}: ${scanned.reason ?? 'scan refused'}`,
        { level: 'warn' },
      )
      return null
    }
    scannedHooks = scanned.patterns
    try {
      const result = await loadRegisterNamespace(plugin, modulePath)
      loaded = result.namespace
      vmContext = result.context
    } catch (err) {
      logForDebugging(
        `Failed to load function hooks module ${modulePath}: ${describeThrown(err)}`,
        { level: 'warn' },
      )
      return null
    }
  }
  if (typeof loaded.register !== 'function') return null
  const membrane =
    vmContext !== undefined ? createRegisterVmMembrane(vmContext) : undefined
  const patterns: string[] = []
  const hooks: LoadedFunctionHook[] = []
  const seen = new Set<string>()
  const told = new WeakSet<LoadedFunctionHook>()
  let isRegistered = false
  const on = (
    pattern: unknown,
    matcherOrHook?: unknown,
    maybeHook?: unknown,
  ) => {
    if (typeof pattern !== 'string') {
      throw new Error(`${plugin.name}: on() pattern is not a string`)
    }
    const activeStartFrame = getActiveSessionStartFrame(plugin.name)
    if (isRegistered && activeStartFrame === undefined) {
      throw new Error(
        `${plugin.name}: on("${pattern}") after register() returned: on() is for register() and a running session.start hook`,
      )
    }
    const parsed = parseFunctionHookPattern(pattern)
    if (!parsed.ok) throw new Error(`${plugin.name}: on(): ${parsed.reason}`)
    if (activeStartFrame !== undefined) {
      validateLateSessionStartHooks(
        {
          pluginName: plugin.name,
          ...(scannedHooks !== undefined
            ? { scan: { hooks: scannedHooks } }
            : {}),
        },
        [pattern],
      )
    }
    const hook = maybeHook === undefined ? matcherOrHook : maybeHook
    const matcher = maybeHook === undefined ? undefined : matcherOrHook
    if (typeof hook !== 'function') {
      throw new Error(`${plugin.name}: on("${pattern}") takes a function`)
    }
    const isBuiltin =
      plugin.tier === 'builtin' ||
      plugin.tier === 'prepend' ||
      plugin.tier === 'core'
    const matcherReason = checkMatcher(pattern, matcher, isBuiltin)
    if (matcherReason !== undefined) {
      throw new Error(`${plugin.name}: ${pattern}: ${matcherReason}`)
    }
    // densable `ltr` — warn, do not fail the load.
    if (
      (pattern === 'ui.render' || pattern === 'classic.ui.render') &&
      matcher !== undefined
    ) {
      const never = uiRenderMatcherNeverRuns(matcher)
      if (never !== undefined) {
        logForDebugging(
          `hooks module ${plugin.name}: on("ui.render", ${JSON.stringify(matcher)}) ${never}`,
          { level: 'warn' },
        )
      }
    }
    const hasMatcher = matcher !== undefined
    const isWildcard =
      pattern === '*' || pattern.endsWith('.*') || pattern.startsWith('!')
    if (!hasMatcher || isWildcard) {
      if (seen.has(pattern)) {
        throw new Error(`${plugin.name}: on("${pattern}") registered twice`)
      }
      seen.add(pattern)
    }
    patterns.push(pattern)
    const wrappedHook =
      membrane !== undefined
        ? wrapVmHookHandler(membrane, hook as FunctionHookHandler)
        : (hook as FunctionHookHandler)
    const recorded: LoadedFunctionHook = {
      pattern,
      matcher,
      hook: wrappedHook,
    }
    hooks.push(recorded)
    if (isRegistered && activeStartFrame !== undefined) {
      activeStartFrame.onLateRegistered?.(pattern)
      const liveMod = fhState().loadedModules.find(
        mod => mod.name === plugin.name && mod.status !== 'unloaded',
      )
      if (liveMod) {
        liveMod.patterns = [...liveMod.patterns, pattern]
        liveMod.hooks = [...(liveMod.hooks ?? []), recorded]
        fhState().hookRegistrationEpoch += 1
        queueMicrotask(() => {
          told.add(recorded)
          fhState().functionHooksHost.hooked?.(
            liveMod.environmentId ?? liveMod.name,
            [
              {
                pattern: recorded.pattern,
                ...(recorded.matcher !== undefined && {
                  matcher: recorded.matcher,
                }),
                ...(recorded.catch !== undefined && { caught: true as const }),
              },
            ],
          )
        })
      }
    }
    return {
      catch(handler: unknown) {
        if (told.has(recorded)) {
          throw new Error(
            `${plugin.name}: on("${pattern}").catch() too late: .catch() goes on the same statement as its on()`,
          )
        }
        if (typeof handler !== 'function') {
          throw new Error(
            `${plugin.name}: on("${pattern}").catch() takes a function`,
          )
        }
        if (recorded.catch) {
          throw new Error(
            `${plugin.name}: on("${pattern}").catch() called twice`,
          )
        }
        if (pattern === 'engine.create') {
          throw new Error(
            `${plugin.name}: on("engine.create").catch() does not apply`,
          )
        }
        recorded.catch =
          membrane !== undefined
            ? wrapVmHookHandler(membrane, handler as FunctionHookHandler)
            : (handler as FunctionHookHandler)
      },
    }
  }
  const effectiveOptions = resolveEffectivePluginOptions(plugin)
  try {
    if (membrane !== undefined) {
      await loaded.register(
        membrane.wrapOn(on),
        membrane.wrapToVm(effectiveOptions),
      )
    } else {
      await loaded.register(on, effectiveOptions)
    }
  } catch (err) {
    logForDebugging(
      `hooks module ${plugin.name} register() failed: ${describeThrown(err)}`,
      { level: 'warn' },
    )
    return null
  }
  isRegistered = true
  for (const h of hooks) told.add(h)
  const surfaceModules =
    source !== '' && plugin.path !== BUILTIN_MARKETPLACE_NAME
      ? loadScannedSurfaceModules(
          plugin.path,
          scanClientModulePaths(source),
          registerFilePath,
        )
      : []
  const computedPluginVersion = computePluginVersion(plugin, source)
  return {
    name: plugin.name,
    root: plugin.path,
    patterns,
    hooks,
    ...(surfaceModules.length > 0 && { surfaceModules }),
    ...(plugin.source !== undefined && { pluginStorageId: plugin.source }),
    ...(computedPluginVersion !== undefined && {
      pluginVersion: computedPluginVersion,
    }),
    ...(plugin.link !== undefined && { link: plugin.link }),
    ...(plugin.tier !== undefined && { tier: plugin.tier }),
    ...(plugin.tier === 'prepend' && { isManaged: true }),
    ...(nativeModule !== undefined && { native: true }),
  }
}

function computePluginVersion(
  plugin: FunctionHookPlugin,
  source?: string,
): string | undefined {
  let manifestVersion: string | undefined
  if (plugin.path && plugin.path !== BUILTIN_MARKETPLACE_NAME) {
    try {
      const manifestRaw = readFileSync(
        join(plugin.path, '.claude-plugin', 'plugin.json'),
        'utf8',
      )
      const parsed = JSON.parse(manifestRaw) as { version?: unknown }
      if (typeof parsed.version === 'string' && parsed.version !== '') {
        manifestVersion = parsed.version
      }
    } catch {
      // manifest optional
    }
  }
  let effectiveSource = source
  if (
    effectiveSource === undefined &&
    plugin.path &&
    plugin.path !== BUILTIN_MARKETPLACE_NAME
  ) {
    try {
      effectiveSource = readFileSync(join(plugin.path, REGISTER_FILE), 'utf8')
    } catch {
      effectiveSource = undefined
    }
  }
  const sourceDigest =
    effectiveSource && effectiveSource !== ''
      ? createHash('sha256').update(effectiveSource).digest('hex').slice(0, 12)
      : undefined
  if (manifestVersion && sourceDigest) {
    return `${manifestVersion}:${sourceDigest}`
  }
  return manifestVersion ?? sourceDigest
}

runtimeBridge.unloadModule = unloadModule
runtimeBridge.retireModule = retireFunctionHooksModule

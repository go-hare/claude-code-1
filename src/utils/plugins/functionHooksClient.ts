/**
 * densable 2.1.282 Client host: `Oe` / `yQn` / `to` / `so`.
 *
 * `environmentFor` loads scanned surface modules. `acquire` holds an instance
 * keyed `plugin surface requestId key`. Failed snapshots use gold strings.
 * A drawn tree is the surface export's return (object from `h`, or a string
 * JSON tree). No invented iframe.
 */
import { existsSync, lstatSync, realpathSync, readFileSync } from 'fs'
import * as nodeModule from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { pathToFileURL } from 'url'
import vm, {
  createContext,
  runInContext,
  Script,
  type Context,
  type SourceTextModule,
} from 'vm'
import {
  SURFACE_LIMITS,
  installSurfaceRuntime,
  type SurfaceRuntime,
} from './functionHooksSurfaceRuntime.js'
import { qre } from './pluginDrawError.js'
import { loadTypeScript } from './pluginHooksValidate.js'
import { logForDebugging } from '../debug.js'
import {
  getActiveSessionFromAls,
  getBootstrapSession,
  RootSessionSlot,
  runWithSession,
} from '../sessionHost.js'
import type { Session } from '../sessionRoot.js'

const LOADING = Object.freeze({ status: 'loading' as const })
const UNPROMPTED_RENDER_CAP = 3
const POST_CHARS = 4096
const CLOCK_MIN_MS = 16
/** densable `zWe` — surface module top-level settle. */
const SURFACE_READY_MS = 10_000
/** densable `fe` — `le()` cap before ellipsis. */
const CLIENT_FAIL_CHARS = 500
/** densable `DS` / `mO` — ui.fault reason line before ellipsis. */
const CLIENT_FAULT_REASON_CHARS = 200
/** densable `f8n`. */
export const CLIENT_FAULT_EMPTY_REASON = 'the module failed without a message'
/** densable `ez.placeholder` U+10EEEE. */
const CLIENT_FAIL_PLACEHOLDER = 0x10eeee
/** densable `pO` — U+2028/U+2029 treated as spaces in fault reason. */
function isClientFaultLineSep(cp: number): boolean {
  return cp === 0x2028 || cp === 0x2029
}

/**
 * densable `a4` classes: tab/LF/CR, `\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f`,
 * lone surrogate, U+10EEEE. Char-code loop — biome bans those classes in a regex.
 */
function isClientFailControl(cp: number): boolean {
  if (cp === 9 || cp === 10 || cp === 13) return true
  if (cp <= 0x08) return true
  if (cp === 0x0b || cp === 0x0c) return true
  if (cp >= 0x0e && cp <= 0x1f) return true
  if (cp >= 0x7f && cp <= 0x9f) return true
  if (cp >= 0xd800 && cp <= 0xdfff) return true
  return cp === CLIENT_FAIL_PLACEHOLDER
}

/** densable `re(t,n)` — UTF-16 slice, drop a trailing high surrogate. */
function truncateUtf16(text: string, max: number): string {
  if (max <= 0) return ''
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const last = cut.charCodeAt(max - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}

export type ClientSnapshot =
  | { status: 'loading' }
  | { status: 'drawn'; tree: unknown }
  | { status: 'failed'; text: string }

/** densable ui.fault / ui_client_fault `phase`. */
export type ClientFaultPhase = 'load' | 'render' | 'run'

export type ClientFaultReport = {
  plugin: string
  surface: string
  component: string
  requestId: string
  element: string
  module: string
  phase: ClientFaultPhase
  reason: string
}

type ClientFaultReporter = (report: ClientFaultReport) => void

/** densable 2.1.289 — modules installs the owning-plugin `ui.fault` dispatcher. */
export function setClientFaultReporter(
  reporter: ClientFaultReporter | undefined,
): void {
  clientState().clientFaultReporter = reporter
}

/** densable `tgn` / `N1t` — Client `host.post` → owning plugin `ui.message`. */
export type ClientMessagePost = {
  plugin: string
  surface: string
  component: string
  requestId: string
  element: string
  module: string
  data: unknown
}

/**
 * densable `Je.post(e.id, tgn(...), reply)` / `f.cancel(e.id)` on unmount.
 * `id` is `re()` (`clientInstanceKey`).
 */
export type ClientMessageEnqueue = ClientMessagePost & { id: string }

type ClientMessagePostHandler = (
  post: ClientMessageEnqueue,
  reply: (value: unknown) => void,
) => void

export function setClientMessagePostHandler(
  handler: ClientMessagePostHandler | undefined,
): void {
  clientState().clientMessagePostHandler = handler
}

export function setClientMessageCancelHandler(
  handler: ((id: string) => void) | undefined,
): void {
  clientState().clientMessageCancelHandler = handler
}

/** densable `xYe` (`TP()`) — bridge Client surface held handles into `pressHandlers`. */
export type ClientPressBridge = {
  hold: (plugin: string, run: (event: unknown) => void) => number
  release: (plugin: string, handles: readonly number[]) => void
  forget: (plugin?: string) => void
}

let defaultClientPressBridge: ClientPressBridge | undefined

function getClientPressBridge(
  state: SessionFunctionHooksClientState,
): ClientPressBridge | undefined {
  return state.clientPressBridgeOverride !== undefined
    ? state.clientPressBridgeOverride.value
    : defaultClientPressBridge
}

export function setClientPressBridge(
  bridge: ClientPressBridge | undefined,
): void {
  if (getActiveSessionFromAls() === undefined) {
    defaultClientPressBridge = bridge
    clientState().clientPressBridgeOverride = undefined
    return
  }
  clientState().clientPressBridgeOverride = { value: bridge }
}

export type ClientInstance = {
  id: string
  plugin: string
  module: string
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => ClientSnapshot
  setProps: (props: unknown) => void
  /** densable `Xt(()=>i.laidOut())` — marks the host as laid out for Z() budget. */
  laidOut: () => void
  resize: (columns: number, rows: number) => void
  pointer: (event: Record<string, unknown>) => void
  key: (event: Record<string, unknown>) => void
  acceptsPointer: () => boolean
  acceptsKeys: () => boolean
  /**
   * densable `threw` — React BO onError. Stamps `thrownAt=P(e,renderedAt)` after fail.
   */
  threw: (error: unknown) => void
  /**
   * densable `drawnAgain` — remount via `B(e)` when thrownAt is set, holders>0,
   * and `P(e,L())` moved (terminal size / props).
   */
  drawnAgain: () => void
  runHeld: (handle: number, event: unknown) => void
  dropHeld: (handles: number[]) => void
  release: () => void
}

export type SurfaceModuleScan = {
  module: string
  modulePath: string
  component: string
  source: string
}

type SurfaceHandle = {
  render: () => unknown
  setProps: (props: unknown) => void
  resize: (columns: number, rows: number) => void
  pointer: (event: unknown) => void
  key: (event: unknown) => void
  hasPointerListener: () => boolean
  hasKeyListener: () => boolean
  runHeld: (handle: number, event: unknown) => void
  dropHeld: (handles: number[]) => void
  unmount: () => void
}

type SurfaceHostFns = {
  schedule: () => void
  post: (data: unknown) => void
  startTimer: (ms: number, tick: () => void) => () => void
  fault: (reason: string) => void
}

type SurfaceEnvironment = {
  mount: (input: {
    module: string
    props: unknown
    host: SurfaceHostFns
  }) => SurfaceHandle
}

type MountedSurface = {
  module: string
  host: SurfaceHostFns
  timers: Map<number, () => void>
}

type ClientRecord = {
  id: string
  session: Session | undefined
  state: SessionFunctionHooksClientState
  plugin: string
  module: string
  element: string
  requestId: string
  surfaceName: string
  /** densable fault.component — Pane/AbovePrompt when known; else `Client`. */
  component: string
  props: unknown
  columns: number
  rows: number
  surface: SurfaceHandle | undefined
  held: Array<{ surfaceHandle: number; environmentHandle: number }>
  snapshot: ClientSnapshot
  listeners: Set<() => void>
  holders: number
  isDestroyed: boolean
  isDirty: boolean
  isRendering: boolean
  unpromptedRenders: number
  renderTimer: ReturnType<typeof setImmediate> | undefined
  mountGeneration: number
  destroyTimer: ReturnType<typeof setTimeout> | undefined
  /** densable `renderedAt` — last successful paint's `L()` stamp. */
  renderedAt: string
  /** densable `thrownAt` — `P(e, renderedAt)` after React BO `threw`. */
  thrownAt: string | undefined
  /** densable `terminal` — last `L()` seen by Z(). */
  terminal: string
  /** densable `measurings` — in-frame box-size paints. */
  measurings: number
  /** densable `isUnsettled` — skipped a paint this measure window. */
  isUnsettled: boolean
  /** densable `frameOutcome`. */
  frameOutcome: 'unmeasured' | 'measured' | 'passed over'
}

/** densable `se` — per-instance measurings cap before skip. */
const MEASURE_INSTANCE_CAP = 8
/** densable `ne` — frame-wide pass-over cap after laidOut. */
const MEASURE_FRAME_CAP = 20

/**
 * densable `d3` slice used by Client `L()`.
 * Gold: `[r?.columns, r?.rows, r?.conversationColumns].join("x")`.
 */
export type ClientTerminalSize = {
  columns: number
  rows: number
  conversationColumns: number
}

type SessionFunctionHooksClientState = {
  clientFaultReporter: ClientFaultReporter | undefined
  clientMessagePostHandler: ClientMessagePostHandler | undefined
  clientMessageCancelHandler: ((id: string) => void) | undefined
  clientPressBridgeOverride:
    | { value: ClientPressBridge | undefined }
    | undefined
  instances: Map<string, ClientRecord>
  /** densable factory `u` — host called `laidOut()` this measure window. */
  laidOutLive: boolean
  /** densable factory `a` — pass-overs counted after laidOut. */
  measurePassOvers: number
  /** densable `m` — reset measurings at end of frame. */
  measureResetTimer: ReturnType<typeof setImmediate> | undefined
  clientTerminalSize: ClientTerminalSize | undefined
  environments: Map<string, { loading: Promise<SurfaceEnvironment> }>
  pluginSurfaces: Map<string, { root: string; modules: SurfaceModuleScan[] }>
}

const sessionClientStateSlot =
  new RootSessionSlot<SessionFunctionHooksClientState>(() => ({
    clientFaultReporter: undefined,
    clientMessagePostHandler: undefined,
    clientMessageCancelHandler: undefined,
    clientPressBridgeOverride: undefined,
    instances: new Map(),
    laidOutLive: false,
    measurePassOvers: 0,
    measureResetTimer: undefined,
    clientTerminalSize: undefined,
    environments: new Map(),
    pluginSurfaces: new Map(),
  }))

function clientState(): SessionFunctionHooksClientState {
  return sessionClientStateSlot.of(getBootstrapSession())
}

/** densable `sst` / `d3.set` — panes host writes the three-part `L()` stamp. */
export function setClientTerminalSize(
  next: ClientTerminalSize | undefined,
): void {
  clientState().clientTerminalSize = next
}

function clientTerminalStampFor(
  state: SessionFunctionHooksClientState,
): string {
  const r = state.clientTerminalSize
  if (r !== undefined) {
    return [r.columns, r.rows, r.conversationColumns].join('x')
  }
  const columns = process.stdout.columns ?? 0
  const rows = process.stdout.rows ?? 0
  return [columns, rows, Math.max(1, columns)].join('x')
}

/**
 * densable `L()` — three-part stamp for thrownAt / Z skip.
 */
export function clientTerminalStamp(): string {
  return clientTerminalStampFor(clientState())
}

/** densable `Bn({props})` slice of `P(e,o)`. */
function clientPropsStamp(props: unknown): string {
  try {
    return JSON.stringify(props) ?? ''
  } catch {
    return Object.prototype.toString.call(props)
  }
}

/** densable `P(e,o)` — `${o} ${Bn({props:e.handedProps})}`. */
function clientThrowStamp(record: ClientRecord, size: string): string {
  return `${size} ${clientPropsStamp(record.props)}`
}

function scheduleMeasureReset(state: SessionFunctionHooksClientState): void {
  state.measureResetTimer ??= setImmediate(() => {
    state.measureResetTimer = undefined
    state.measurePassOvers = 0
    for (const record of state.instances.values()) {
      // densable Y: `isUnsettled &&= frameOutcome!=="measured"`
      record.isUnsettled =
        record.isUnsettled && record.frameOutcome !== 'measured'
      record.measurings = 0
      record.frameOutcome = 'unmeasured'
    }
  })
}

export function setPluginSurfaceModules(
  plugin: string,
  root: string | undefined,
  modules: readonly SurfaceModuleScan[],
): void {
  const state = clientState()
  state.pluginSurfaces.set(plugin, { root: root ?? '', modules: [...modules] })
  state.environments.delete(plugin)
}

export function forgetPluginSurfaceModules(plugin?: string): void {
  const state = clientState()
  const pressBridge = getClientPressBridge(state)
  if (plugin === undefined) {
    state.pluginSurfaces.clear()
    state.environments.clear()
    pressBridge?.forget()
    return
  }
  state.pluginSurfaces.delete(plugin)
  state.environments.delete(plugin)
  pressBridge?.forget(plugin)
}

/** densable `FS.moduleFor` lookup of scanned surface modules. */
export function getPluginSurfaceModules(
  plugin: string,
): { root: string; modules: SurfaceModuleScan[] } | undefined {
  const held = clientState().pluginSurfaces.get(plugin)
  if (held === undefined || held.modules.length === 0) return undefined
  return { root: held.root, modules: [...held.modules] }
}

/** densable `Z` — plugin, surface, requestId, key. */
export function clientInstanceKey(input: {
  plugin: string
  surface: string
  requestId: string
  key: string
}): string {
  return [input.plugin, input.surface, input.requestId, input.key].join(' ')
}

function notify(record: ClientRecord): void {
  for (const listener of record.listeners) listener()
}

function setSnapshot(record: ClientRecord, snapshot: ClientSnapshot): void {
  record.snapshot = snapshot
  notify(record)
}

/** densable `le(r)` — `r.replace(a4," ")` then cap `fe` + U+2026. */
export function sanitizeClientFailMessage(message: string): string {
  let cleaned = ''
  for (const ch of String(message)) {
    const cp = ch.codePointAt(0) ?? 0
    cleaned += isClientFailControl(cp) ? ' ' : ch
  }
  return cleaned.length > CLIENT_FAIL_CHARS
    ? `${truncateUtf16(cleaned, CLIENT_FAIL_CHARS)}…`
    : cleaned
}

/** densable `de(plugin, module, message)` — strip existing plugin prefix, keep `Client ${module}: `. */
function clientDetail(plugin: string, module: string, message: string): string {
  const sanitized = sanitizeClientFailMessage(message)
  const prefix = `${plugin}: `
  const stripped = sanitized.startsWith(prefix)
    ? sanitized.slice(prefix.length)
    : sanitized
  const client = `Client ${module}: `
  return stripped.startsWith(client) ? stripped : `${client}${stripped}`
}

/**
 * densable `m8n` then `mO` — scrub plugin/module prefixes, line seps, cap 200.
 * Empty → `the module failed without a message`.
 */
export function scrubClientFaultReason(
  pluginOrMessage: string,
  module?: string,
  message?: string,
): string {
  const hasPrefixArgs = module !== undefined && message !== undefined
  const rawMessage = hasPrefixArgs ? message : pluginOrMessage
  let sanitized = sanitizeClientFailMessage(rawMessage)
  {
    let rebuilt = ''
    for (const ch of sanitized) {
      const cp = ch.codePointAt(0) ?? 0
      rebuilt += isClientFaultLineSep(cp) ? ' ' : ch
    }
    sanitized = rebuilt
  }
  const withoutClient = hasPrefixArgs
    ? (() => {
        const prefix = `${pluginOrMessage}: `
        const client = `Client ${module}: `
        const withoutPlugin = sanitized.startsWith(prefix)
          ? sanitized.slice(prefix.length)
          : sanitized
        return withoutPlugin.startsWith(client)
          ? withoutPlugin.slice(client.length)
          : withoutPlugin
      })()
    : sanitized
  const trimmed = withoutClient.trim()
  const body = trimmed === '' ? CLIENT_FAULT_EMPTY_REASON : trimmed
  if (body.length <= CLIENT_FAULT_REASON_CHARS) return body
  return `${truncateUtf16(body, CLIENT_FAULT_REASON_CHARS - 1)}…`
}

function runInRecordSession<T>(record: ClientRecord, fn: () => T): T {
  if (
    record.session !== undefined &&
    getActiveSessionFromAls() !== record.session
  ) {
    return runWithSession(record.session, fn)
  }
  return fn()
}

function failRecord(
  record: ClientRecord,
  detail: string,
  phase: ClientFaultPhase,
): void {
  unmountSurface(record)
  setSnapshot(record, {
    status: 'failed',
    text: `${record.plugin}: ${clientDetail(record.plugin, record.module, detail)}`,
  })
  // densable 2.1.289: owning plugin's `ui.fault` chain alone (terminal surface).
  runInRecordSession(record, () => {
    record.state.clientFaultReporter?.({
      plugin: record.plugin,
      surface: record.surfaceName,
      component: record.component,
      requestId: record.requestId,
      element: record.element,
      module: record.module,
      phase,
      reason: scrubClientFaultReason(record.plugin, record.module, detail),
    })
  })
}

function releaseRecordHeld(
  record: ClientRecord,
  list: ReadonlyArray<{ surfaceHandle: number; environmentHandle: number }>,
): void {
  if (list.length === 0) return
  runInRecordSession(record, () => {
    getClientPressBridge(record.state)?.release(
      record.plugin,
      list.map(item => item.surfaceHandle),
    )
  })
  try {
    record.surface?.dropHeld(list.map(item => item.environmentHandle))
  } catch {
    /* gold T */
  }
}

function unmountSurface(record: ClientRecord): void {
  record.mountGeneration += 1
  record.isDirty = false
  if (record.renderTimer !== undefined) {
    clearImmediate(record.renderTimer)
    record.renderTimer = undefined
  }
  const prevHeld = record.held
  record.held = []
  releaseRecordHeld(record, prevHeld)
  try {
    record.surface?.unmount()
  } catch {
    /* gold T() swallows into fail */
  }
  record.surface = undefined
  // densable `v()`: `f.cancel(e.id)` after surface.unmount
  runInRecordSession(record, () => {
    record.state.clientMessageCancelHandler?.(record.id)
  })
}

function resetUnprompted(
  state: SessionFunctionHooksClientState,
  plugin: string,
): void {
  for (const record of state.instances.values()) {
    if (record.plugin === plugin) record.unpromptedRenders = 0
  }
}

function paint(record: ClientRecord): void {
  const surface = record.surface
  if (!surface || record.isDestroyed) return
  record.isDirty = false
  record.isRendering = true
  const nextHeld: Array<{ surfaceHandle: number; environmentHandle: number }> =
    []
  let tree: unknown
  try {
    tree = stampHeldPress(record.plugin, surface.render(), (envHandle, key) => {
      const pressBridge = getClientPressBridge(record.state)
      if (!pressBridge) return envHandle
      const surfaceHandle = runInRecordSession(record, () =>
        pressBridge.hold(record.plugin, event => {
          resetUnprompted(record.state, record.plugin)
          if (!record.surface || record.isDestroyed) return
          const baseEvent = {
            plugin: record.plugin,
            element: key,
            component: record.component,
            requestId: record.requestId,
            surface: record.surfaceName,
          }
          const payload =
            event !== null && typeof event === 'object'
              ? { ...baseEvent, ...(event as Record<string, unknown>) }
              : baseEvent
          try {
            record.surface.runHeld(envHandle, payload)
          } catch (err) {
            failRecord(record, errorMessage(err), 'run')
          }
        }),
      )
      nextHeld.push({ surfaceHandle, environmentHandle: envHandle })
      return surfaceHandle
    })
  } catch (err) {
    releaseRecordHeld(record, nextHeld)
    failRecord(record, errorMessage(err), 'render')
    return
  } finally {
    record.isRendering = false
  }
  const prevHeld = record.held
  record.held = nextHeld
  releaseRecordHeld(record, prevHeld)
  record.renderedAt = clientTerminalStampFor(record.state)
  setSnapshot(record, { status: 'drawn', tree })
}

/** densable `de` — skip reason for in-frame measure storm. */
function measureSkipReason(
  record: ClientRecord,
): 'instance' | 'frame' | undefined {
  if (record.measurings >= (record.isUnsettled ? 1 : MEASURE_INSTANCE_CAP)) {
    return 'instance'
  }
  if (
    record.measurings > 0 &&
    record.state.measurePassOvers > MEASURE_FRAME_CAP
  ) {
    return 'frame'
  }
  return undefined
}

/**
 * densable `Z` — resize. After `laidOut`, extra same-terminal measures can
 * skip paint (`le` pass-over). Terminal `L()` change always paints.
 */
function resizeRecord(
  record: ClientRecord,
  columns: number,
  rows: number,
): void {
  if (columns === record.columns && rows === record.rows) return
  const state = record.state
  const stamp = clientTerminalStampFor(state)
  const terminalChanged = stamp !== record.terminal
  const afterLayout =
    state.laidOutLive && !terminalChanged && record.measurings > 0
  record.terminal = stamp
  record.columns = columns
  record.rows = rows
  if (afterLayout) {
    state.measurePassOvers += 1
    state.laidOutLive = false
  }
  const skip = terminalChanged ? undefined : measureSkipReason(record)
  if (skip !== undefined) {
    record.frameOutcome = 'passed over'
    try {
      record.surface?.resize(columns, rows)
    } catch {
      /* gold T */
    }
    if (!record.isUnsettled) record.isUnsettled = true
    // densable `Re` / `yo(e,o)` unique English (not telemetry yo).
    logForDebugging(
      skip === 'instance'
        ? `Client: its region changed size on each of ${MEASURE_INSTANCE_CAP} measurings in one frame, so it is drawn as last measured; give the Client a height and a width, or draw no more than surface.rows and surface.columns`
        : `Client: the Clients on screen were measured again in ${MEASURE_FRAME_CAP} passes of one frame, this one in the next, so it is drawn as last measured; some change their region at every measuring: give each a height and a width, or draw no more than surface.rows and surface.columns`,
      { level: 'warn' },
    )
    return
  }
  if (!terminalChanged) record.measurings += 1
  if (record.frameOutcome === 'unmeasured') record.frameOutcome = 'measured'
  scheduleMeasureReset(state)
  if (terminalChanged) resetUnprompted(state, record.plugin)
  if (!record.surface) return
  try {
    record.surface.resize(columns, rows)
  } catch {
    /* gold T */
  }
  paint(record)
}

function markLaidOut(state: SessionFunctionHooksClientState): void {
  state.laidOutLive = true
}

function threwRecord(record: ClientRecord, error: unknown): void {
  if (record.surface === undefined || record.isDestroyed) return
  failRecord(record, errorMessage(error), 'render')
  record.thrownAt = clientThrowStamp(record, record.renderedAt)
}

/** densable `drawnAgain` — remount when throw stamp moved and holders>0. */
function drawnAgainRecord(record: ClientRecord): void {
  if (
    record.thrownAt === undefined ||
    record.holders <= 0 ||
    record.isDestroyed
  ) {
    return
  }
  if (
    record.thrownAt ===
    clientThrowStamp(record, clientTerminalStampFor(record.state))
  ) {
    return
  }
  if (record.surface) return
  mountWhenReady(record)
}

function schedule(record: ClientRecord): void {
  if (record.isDirty || record.isDestroyed || !record.surface) return
  if (record.unpromptedRenders >= UNPROMPTED_RENDER_CAP) {
    const err = `set its state again after each of ${record.unpromptedRenders} renders, nothing heard between; set state on a pointer or key event, a tick, a press or new props, and let a render settle`
    if (record.isRendering) throw new Error(err)
    failRecord(record, err, 'run')
    return
  }
  record.isDirty = true
  record.renderTimer = setImmediate(() => {
    record.renderTimer = undefined
    if (record.isDirty) {
      record.unpromptedRenders += 1
      paint(record)
    }
  })
}

/** densable `xe`/`ge` — stamp `{plugin,handle}` press from trampoline `held`. */
function stampHeldPress(
  plugin: string,
  tree: unknown,
  mapHandle: (handle: number, elementKey: string) => number = handle => handle,
): unknown {
  const walk = (node: unknown): unknown => {
    if (typeof node !== 'object' || node === null) return node
    if (Array.isArray(node)) return node.map(walk)
    const rec = node as Record<string, unknown>
    const out: Record<string, unknown> = { type: rec.type }
    if (rec.props !== undefined) out.props = rec.props
    if (rec.hover !== undefined) out.hover = rec.hover
    if (typeof rec.held === 'number') {
      const propsRec =
        typeof rec.props === 'object' && rec.props !== null
          ? (rec.props as Record<string, unknown>)
          : undefined
      const elementKey = typeof propsRec?.key === 'string' ? propsRec.key : ''
      out.press = { plugin, handle: mapHandle(rec.held, elementKey) }
    }
    if (Array.isArray(rec.children)) {
      out.children = rec.children.map(walk)
    }
    return out
  }
  return walk(tree)
}

const SURFACE_ISOLATE_HELPERS_SOURCE = `(() => {
  const _Object = Object
  const _Array = Array
  const _keys = _Object.keys
  const _isArray = _Array.isArray
  const _freeze = _Object.freeze
  function Fragment(props) {
    return props ? props.children : undefined
  }
  function h(type, props, ...rest) {
    const children = []
    const flatten = value => {
      if (value === undefined || value === null || value === false) return
      if (_isArray(value)) {
        for (let i = 0; i < value.length; i++) flatten(value[i])
        return
      }
      children.push(value)
    }
    flatten(rest)
    if (typeof type === 'function') {
      const nextProps = props ? { ...props, children } : { children }
      return type(nextProps)
    }
    if (typeof type !== 'string') return null
    const handlerKey =
      type === 'Button'
        ? 'onPress'
        : type === 'Input' || type === 'Select'
          ? 'onEvent'
          : undefined
    const cleaned = {}
    let handler
    if (props && typeof props === 'object') {
      const propKeys = _keys(props)
      for (let i = 0; i < propKeys.length; i++) {
        const name = propKeys[i]
        const value = props[name]
        if (name === 'children' || value === null || value === undefined) continue
        if (handlerKey !== undefined && name === handlerKey) {
          handler = value
          continue
        }
        cleaned[name] = value
      }
    }
    const node = { type }
    if (_keys(cleaned).length > 0) node.props = cleaned
    if (children.length > 0) node.children = children
    if (handler !== undefined && handlerKey !== undefined) {
      node[handlerKey] = handler
    }
    return node
  }
  _Object.defineProperty(globalThis, 'Fragment', {
    value: _freeze(Fragment),
    writable: false,
    configurable: false,
    enumerable: true,
  })
  _Object.defineProperty(globalThis, 'h', {
    value: _freeze(h),
    writable: false,
    configurable: false,
    enumerable: true,
  })
})()`

/**
 * densable `ho` — try/catch around a boolean probe. Gold `Ta` uses this so a
 * bun-shared `Error` constructor cannot recurse `instanceof` into the patch.
 */
function probe(run: () => boolean): boolean {
  try {
    return run()
  } catch {
    return false
  }
}

/** densable `Qsn` — host `instanceof Error` wrapped in `ho`. */
function hostIsError(value: unknown): value is Error {
  return probe(() => value instanceof Error)
}

function errorMessage(err: unknown): string {
  return hostIsError(err) ? err.message : String(err)
}

/** densable `pe` — Script / module.evaluate budget (`ICe(pe, budgetMs)`). */
const SURFACE_EVALUATE_MS = 1000

/**
 * Shared VM isolate hardening used by both surface modules and function-hook
 * plugin loaders: removes dangerous globals, locks `Error.prepareStackTrace`,
 * and freezes isolate intrinsics without mutating any aliased host intrinsic.
 */
export function hardenVmIsolateContext(context: Context): void {
  const isolateError = runInContext('Error', context) as typeof Error
  const errorIsAliased = isolateError === Error
  try {
    runInContext(
      `((skipErrorCtor) => {
        if (!skipErrorCtor) {
          try {
            Object.defineProperty(Error, 'prepareStackTrace', {
              value: (err, sites) => String(err.stack ?? err),
              writable: false,
              configurable: false,
            })
          } catch {}
        }
        for (const g of [
          'ShadowRealm', 'WebAssembly', 'FinalizationRegistry', 'WeakRef',
          'Atomics', 'SharedArrayBuffer', 'queueMicrotask', '$vm', 'gc',
          'edenGC', 'fullGC', 'print', 'readFile', 'Loader',
          'process', 'require', 'Bun', 'Deno', 'fetch',
        ]) {
          try { delete globalThis[g] } catch {}
        }
      })`,
      context,
    )(errorIsAliased)
  } catch {
    /* bun may refuse some deletes */
  }
  // Never skip hardening isolate intrinsics even if Error happens to be aliased;
  // only skip mutating Error itself when aliased to the host constructor.
  hardenIsolateIntrinsics(context, errorIsAliased)
  if (!errorIsAliased) {
    try {
      const ordinary = Function.prototype[Symbol.hasInstance]
      const patch = runInContext(
        `(isError => {
          const ordinary = Function.prototype[Symbol.hasInstance]
          Object.defineProperty(Error, Symbol.hasInstance, {
            value: function hasInstance(value) {
              return this === Error ? isError(value) : ordinary.call(this, value)
            },
          })
        })`,
        context,
      ) as (isError: (value: unknown) => boolean) => void
      patch(
        (value: unknown) =>
          hostIsError(value) || probe(() => ordinary.call(isolateError, value)),
      )
    } catch {
      /* bun may refuse Error[Symbol.hasInstance] */
    }
  }
}

/** densable `hvo` / `eMe` — isolate context, no wasm/eval strings, drop escape globals. */
export function createSurfaceVmContext(): Context {
  /** densable `wa=()=>Object.create(null)` — isolate fills Error/Object, never inject host functions. */
  const sandbox = Object.create(null) as Record<string, unknown>
  const context = createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  })
  // Define h and Fragment entirely inside the isolate realm BEFORE freezing
  // intrinsics so h.constructor / Fragment.constructor / returned element
  // objects belong strictly to the isolate realm (no host Function escape).
  runInContext(SURFACE_ISOLATE_HELPERS_SOURCE, context)
  hardenVmIsolateContext(context)
  return context
}

/**
 * densable `eMe` remainder — enableOverride + freeze isolate intrinsics.
 * Never skipped; selectively omits mutating Error constructors only if aliased.
 */
function hardenIsolateIntrinsics(
  context: Context,
  skipErrorCtors = false,
): void {
  try {
    const fn = runInContext(
      `((skipErrorCtors) => {
        function enableOverride(proto, key) {
          const d = Object.getOwnPropertyDescriptor(proto, key);
          if (!d || 'get' in d) return;
          const v = d.value;
          Object.defineProperty(proto, key, {
            get() { return v },
            set(nv) {
              if (this === proto) return;
              Object.defineProperty(this, key, {
                value: nv, writable: true, enumerable: true, configurable: true,
              });
            },
            enumerable: d.enumerable, configurable: true,
          });
        }
        const errorCtors = skipErrorCtors
          ? []
          : [
              Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError,
              URIError, AggregateError, globalThis.SuppressedError,
            ].filter(Boolean);
        const errorProtos = errorCtors.map(C => C.prototype);
        for (const [proto, keys] of [
          [Object.prototype, Object.getOwnPropertyNames(Object.prototype)],
          [Function.prototype, ['toString', 'constructor', 'name', 'length']],
          [Array.prototype, ['toString', 'constructor']],
          [Date.prototype, ['toString', 'toLocaleString', 'valueOf', 'constructor']],
          ...errorProtos.map(p => [p, ['name', 'message', 'toString', 'constructor']]),
        ]) for (const k of keys) enableOverride(proto, k);
        for (const C of [
          Promise, Object, Array, Function, globalThis.Iterator,
          Map, Set, WeakMap, WeakSet,
          String, Number, Boolean, Symbol, BigInt,
          Date, RegExp, ArrayBuffer, DataView,
          ...errorCtors,
          typeof URL !== 'undefined' ? URL : undefined,
        ].filter(Boolean)) {
          Object.freeze(C);
          Object.freeze(C.prototype);
        }
        for (const C of [
          Object.getPrototypeOf(Int8Array),
          Int8Array, Uint8Array, Uint8ClampedArray,
          Int16Array, Uint16Array, Int32Array, Uint32Array,
          globalThis.Float16Array, Float32Array, Float64Array,
          BigInt64Array, BigUint64Array,
        ].filter(Boolean)) {
          Object.freeze(C);
          Object.freeze(C.prototype);
        }
        for (const f of [async () => {}, function* () {}, async function* () {}]) {
          Object.freeze(f.constructor);
          Object.freeze(f.constructor.prototype);
        }
        for (const C of [
          globalThis.DisposableStack, globalThis.AsyncDisposableStack,
          globalThis.Intl,
        ].filter(Boolean)) {
          Object.freeze(C);
          if (C.prototype) Object.freeze(C.prototype);
        }
        for (const ns of [JSON, Math, Reflect, Proxy]) Object.freeze(ns);
        Object.defineProperty(globalThis, 'then', {
          value: undefined, writable: false, configurable: false,
        });
        if (typeof Intl !== 'undefined') {
          for (const k of Object.getOwnPropertyNames(Intl)) {
            const C = Intl[k];
            if (typeof C === 'function') {
              Object.freeze(C);
              if (C.prototype) Object.freeze(C.prototype);
            }
          }
        }
      })`,
      context,
    ) as (skip: boolean) => void
    fn(skipErrorCtors)
  } catch {
    /* bun may refuse freeze */
  }
}

/**
 * densable `tMe` — clone host values into the isolate (drop functions,
 * skip `__proto__`, cap errors stay walker-created).
 */
function cloneIntoIsolate(context: Context, value: unknown): unknown {
  const clone = runInContext(
    `(() => {
      const _WeakMap = WeakMap, _WeakSet = WeakSet, _isArray = Array.isArray,
            _keys = Object.keys, _defineProperty = Object.defineProperty,
            _Error = Error, _isSafeInteger = Number.isSafeInteger
      const _capSet = new _WeakSet()
      function capErr(msg) {
        const e = new _Error(msg)
        _capSet.add(e)
        return e
      }
      function isCap(e) {
        try { return _capSet.has(e) } catch { return false }
      }
      return (hostVal) => {
        const seen = new _WeakMap()
        function c(v) {
          if (typeof v === 'function') return undefined
          if (v === null || typeof v !== 'object') return v
          const hit = seen.get(v); if (hit !== undefined) return hit
          if (_isArray(v)) {
            let len
            try { len = v.length } catch {
              throw new _Error('unable to read array length across the workflow VM boundary')
            }
            if (typeof len !== 'number' || !_isSafeInteger(len)) {
              throw capErr('array length is not a safe integer across the workflow VM boundary')
            }
            const out = []; seen.set(v, out)
            for (let i = 0; i < len; i++) {
              try { out[i] = c(v[i]) } catch (e) { if (isCap(e)) throw e; out[i] = undefined }
            }
            return out
          }
          const out = {}; seen.set(v, out)
          let ks; try { ks = _keys(v) } catch { return out }
          for (const k of ks) {
            if (k === '__proto__') continue
            try {
              const vk = v[k]
              if (typeof vk === 'function') continue
              _defineProperty(out, k, { value: c(vk), writable: true, enumerable: true, configurable: true })
            } catch (e) { if (isCap(e)) throw e }
          }
          return out
        }
        return c(hostVal)
      }
    })()`,
    context,
  ) as (hostVal: unknown) => unknown
  return clone(value)
}

async function withReadyMs<T>(
  work: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function realpathOrSelf(file: string): string {
  try {
    return realpathSync(file)
  } catch {
    return file
  }
}

function insidePluginRoot(root: string, file: string): boolean {
  const fromRoot = relative(realpathOrSelf(root), realpathOrSelf(file))
  return (
    fromRoot === '' ||
    (!fromRoot.startsWith(`..${sep}`) &&
      fromRoot !== '..' &&
      !isAbsolute(fromRoot))
  )
}

/** densable `Rqe`. */
const SURFACE_KIT = 'claude-code'

/**
 * densable `J2n` / `Lr` — isolate `import "claude-code"` kit. Gold loads
 * `state-library.js` from the SEA; the public table is atom/derive/memberOf/read/update.
 */
/**
 * densable isolate `J2n` public table (`atom`/`derive`/`memberOf`/`read`/`update`)
 * plus host `ko` freeze of atom initial. SEA `state-library.js` txt is bunfs-only.
 */
const SURFACE_KIT_SOURCE = `const atomTag = Symbol.for('claude-code.state.atom')
const derivedTag = Symbol.for('claude-code.state.derived')
function ko(value) {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  for (const item of Object.values(value)) ko(item)
  return Object.freeze(value)
}
export function atom(init) {
  let value = ko(typeof init === 'function' ? init() : init)
  const listeners = new Set()
  const held = {
    [atomTag]: true,
    get() { return value },
    set(nextValue) {
      value = ko(nextValue)
      for (const listener of listeners) listener()
    },
    sub(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  }
  return Object.freeze(held)
}
export function derive(fn) {
  return Object.freeze({
    [derivedTag]: true,
    get: fn,
    set() {},
    sub() { return () => {} },
  })
}
export function memberOf(held, key) {
  return Object.freeze({
    get() { return held.get()?.[key] },
    set(nextValue) {
      const cur = held.get()
      if (cur && typeof cur === 'object') held.set({ ...cur, [key]: nextValue })
    },
    sub(listener) { return held.sub(listener) },
  })
}
export function read(held) { return held.get() }
export function update(held, fn) {
  held.set(fn(held.get()))
  return held.get()
}
`

/** densable `KGn` / `UKe` — code-like extensions a surface import may end in. */
const SURFACE_CODE_EXT = [
  '.ts',
  '.tsx',
  '.jsx',
  '.js',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
]

/** densable `tPr` — relative specifier, or the `claude-code` kit. */
function isRelativeSurfaceImport(spec: string): boolean {
  return (
    spec === '.' ||
    spec === '..' ||
    spec.startsWith('./') ||
    spec.startsWith('../')
  )
}

function isSurfaceKit(spec: string): boolean {
  return spec === SURFACE_KIT
}

/** densable `Cvo`. */
function surfaceImportDenied(
  pluginName: string,
  specifier: string,
  from: string,
): Error {
  return new Error(
    `${pluginName}: cannot import "${specifier}" (from ${from}): a hooks module imports its own files by relative path and "claude-code", nothing else`,
  )
}

/** densable `zo` — spelled path plus sibling extensions and `index.*`. */
function surfaceFileCandidates(file: string): string[] {
  const out = [file]
  if (file.endsWith('.js')) {
    const stem = file.slice(0, -3)
    out.push(`${stem}.ts`, `${stem}.tsx`)
  }
  if (file.endsWith('.jsx')) out.push(`${file.slice(0, -4)}.tsx`)
  if (file.endsWith('.mjs')) out.push(`${file.slice(0, -4)}.mts`)
  if (file.endsWith('.cjs')) out.push(`${file.slice(0, -4)}.cts`)
  for (const ext of SURFACE_CODE_EXT) {
    out.push(`${file}${ext}`)
    out.push(join(file, `index${ext}`))
  }
  return out
}

/** densable `Fat` — realpath must stay inside the plugin folder and be a file. */
function surfaceRealFile(
  pluginName: string,
  spelled: string,
  file: string,
  root: string,
): string {
  const real = realpathOrSelf(file)
  if (!insidePluginRoot(root, real)) {
    throw new Error(
      `${pluginName}: ${file}: ${real} resolves outside the plugin's folder`,
    )
  }
  try {
    if (!lstatSync(real).isFile()) {
      throw new Error(`${pluginName}: ${spelled}: not a regular file`)
    }
  } catch (err) {
    if (hostIsError(err) && err.message.includes('not a regular file'))
      throw err
    throw new Error(`${pluginName}: ${spelled}: not a regular file`)
  }
  return real
}

/**
 * densable `Avo` — try every `zo` candidate; Fat errors in Xo
 * (`no such file` / `not a regular file` / `resolves outside`) continue.
 */
function pickSurfaceFile(
  pluginName: string,
  specifier: string,
  from: string,
  resolved: string,
  root: string,
  modulePath: string,
): string {
  const prefix = `${pluginName}: cannot import "${specifier}" (from ${from}):`
  const errors: string[] = []
  for (const candidate of surfaceFileCandidates(resolved)) {
    if (candidate !== modulePath && !existsSync(candidate)) continue
    try {
      if (!insidePluginRoot(root, candidate)) {
        throw new Error(`${prefix} it is outside the plugin's folder (${root})`)
      }
      if (candidate === modulePath) return candidate
      return surfaceRealFile(pluginName, specifier, candidate, root)
    } catch (err) {
      const msg = errorMessage(err)
      if (
        msg.includes('no such file') ||
        msg.includes('not a regular file') ||
        msg.includes('resolves outside') ||
        msg.includes('outside the plugin')
      ) {
        errors.push(msg)
        continue
      }
      throw err
    }
  }
  throw new Error(
    errors.length === 0
      ? `${prefix} no such file under ${root}`
      : `${prefix} no such file under ${root}`,
  )
}

function transpileModuleToCommonJs(file: string, source: string): string {
  const ts = loadTypeScript()
  if (!ts) {
    throw new Error(
      `Cannot load module "${file}": vm.SourceTextModule is unavailable (enable --experimental-vm-modules or bundle typescript)`,
    )
  }
  return ts.transpileModule(source, {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
      esModuleInterop: true,
    },
  }).outputText
}

type SurfaceCjsRunner = {
  push: (fn: unknown, exp: unknown, req: unknown, mod: unknown) => number
  drop: (token: number) => void
}

const surfaceCjsRunners = new WeakMap<Context, SurfaceCjsRunner>()

function getOrCreateSurfaceCjsRunner(context: Context): SurfaceCjsRunner {
  const existing = surfaceCjsRunners.get(context)
  if (existing) return existing
  const created = runInContext(
    `(() => {
      const _Object = Object
      const stack = []
      let seq = 0
      _Object.defineProperty(globalThis, '__claude_surface_cjs_run__', {
        value: () => {
          const entry = stack.pop()
          if (entry !== undefined) entry.run()
        },
        enumerable: false,
        writable: false,
        configurable: false,
      })
      return {
        push: (fn, exp, req, mod) => {
          const id = ++seq
          stack.push({ id, run: () => fn(exp, req, mod) })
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
  ) as SurfaceCjsRunner
  surfaceCjsRunners.set(context, created)
  return created
}

async function loadSurfaceFile(
  pluginName: string,
  root: string,
  modulePath: string,
  source: string,
  context: Context,
): Promise<Record<string, unknown>> {
  // Fallback for standard Node.js runtimes where vm.SourceTextModule is not
  // exposed (requires --experimental-vm-modules): transpile to CJS and evaluate
  // strictly inside the same hardened VM context with a VM-realm require bridge.
  if (typeof vm.SourceTextModule !== 'function') {
    const cjsCache = new Map<string, Record<string, unknown>>()
    const sources = new Map<string, string>([[modulePath, source]])
    const cjsRunner = getOrCreateSurfaceCjsRunner(context)

    const evaluateCjs = (id: string, code: string): Record<string, unknown> => {
      const existing = cjsCache.get(id)
      if (existing) return existing
      const modRecord = runInContext(
        '({ exports: Object.create(null) })',
        context,
      ) as { exports: Record<string, unknown> }
      cjsCache.set(id, modRecord.exports)
      const hostReq = (specifier: unknown): unknown => {
        const spec = String(specifier)
        if (isSurfaceKit(spec)) {
          return evaluateCjs(
            SURFACE_KIT,
            transpileModuleToCommonJs(`${SURFACE_KIT}.js`, SURFACE_KIT_SOURCE),
          )
        }
        if (!isRelativeSurfaceImport(spec)) {
          throw surfaceImportDenied(pluginName, spec, id)
        }
        const resolved = resolve(id, '..', spec)
        const file = pickSurfaceFile(
          pluginName,
          spec,
          id,
          resolved,
          root,
          modulePath,
        )
        const raw =
          sources.get(file) ??
          (file === modulePath ? source : readFileSync(file, 'utf8'))
        sources.set(file, raw)
        const rewritten = rewriteClientModuleLiterals(
          transpileSurfaceSource(file, raw),
          file,
          root,
        )
        return evaluateCjs(file, transpileModuleToCommonJs(file, rewritten))
      }
      // Wrap require inside the isolate realm so `require.constructor` is the
      // isolate Function (blocked by codeGeneration.strings=false) and thrown
      // errors are VM-realm Error instances.
      const vmReq = runInContext(
        `(hostReq => {
          const _Error = Error
          const req = spec => {
            try { return hostReq(spec) } catch (e) {
              throw new _Error(e && e.message ? String(e.message) : String(e))
            }
          }
          return Object.freeze(req)
        })`,
        context,
      ) as (fn: (spec: unknown) => unknown) => unknown
      const wrapper = new Script(
        `(function(exports, require, module) {\n${code}\n})`,
        { filename: id },
      ).runInContext(context, { timeout: SURFACE_EVALUATE_MS })
      const runScript = new Script('__claude_surface_cjs_run__()', {
        filename: id,
      })
      const token = cjsRunner.push(
        wrapper,
        modRecord.exports,
        vmReq(hostReq),
        modRecord,
      )
      try {
        runScript.runInContext(context, { timeout: SURFACE_EVALUATE_MS })
      } finally {
        cjsRunner.drop(token)
      }
      cjsCache.set(id, modRecord.exports)
      return modRecord.exports
    }

    const rewritten = rewriteClientModuleLiterals(
      transpileSurfaceSource(modulePath, source),
      modulePath,
      root,
    )
    return evaluateCjs(
      modulePath,
      transpileModuleToCommonJs(modulePath, rewritten),
    )
  }

  const makeVmError = runInContext(
    `((err) => {
      const _Error = Error
      const msg =
        err && typeof err === 'object' && 'message' in err
          ? String(err.message)
          : String(err)
      return new _Error(msg)
    })`,
    context,
  ) as (err: unknown) => Error

  const modules = new Map<string, SourceTextModule>()
  const sources = new Map<string, string>([[modulePath, source]])
  const kit = new vm.SourceTextModule(SURFACE_KIT_SOURCE, {
    identifier: SURFACE_KIT,
    context,
  })
  modules.set(SURFACE_KIT, kit)
  const link = async (specifier: string, referrer: { identifier: string }) => {
    const from = referrer.identifier
    if (isSurfaceKit(specifier)) return kit
    if (!isRelativeSurfaceImport(specifier)) {
      throw surfaceImportDenied(pluginName, specifier, from)
    }
    const resolved = resolve(from, '..', specifier)
    const file = pickSurfaceFile(
      pluginName,
      specifier,
      from,
      resolved,
      root,
      modulePath,
    )
    return moduleFor(file)
  }
  const moduleFor = (file: string): SourceTextModule => {
    const cached = modules.get(file)
    if (cached) return cached
    const raw =
      sources.get(file) ??
      (file === modulePath ? source : readFileSync(file, 'utf8'))
    sources.set(file, raw)
    /** densable `MNo(lin(h,v), h, a)` — transpile then rewrite Client() literals. */
    const text = rewriteClientModuleLiterals(
      transpileSurfaceSource(file, raw),
      file,
      root,
    )
    const created = new vm.SourceTextModule(text, {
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
            await linked.evaluate({ timeout: SURFACE_EVALUATE_MS })
          }
          return linked
        } catch (err) {
          throw makeVmError(err)
        }
      },
    })
    modules.set(file, created)
    return created
  }
  const main = moduleFor(modulePath)
  await main.link(link)
  await withReadyMs(
    Promise.resolve(main.evaluate({ timeout: SURFACE_EVALUATE_MS })),
    SURFACE_READY_MS,
    `its top level did not settle in ${SURFACE_READY_MS}ms`,
  )
  return main.namespace as Record<string, unknown>
}

function pickComponent(
  exports: Record<string, unknown>,
  named: string,
): unknown {
  if (Object.hasOwn(exports, named)) return exports[named]
  if (Object.hasOwn(exports, 'default')) return exports.default
  const caps = Object.keys(exports).filter(key => /^[A-Z]/.test(key))
  if (caps.length === 1) return exports[caps[0]!]
  return undefined
}

async function buildEnvironment(
  state: SessionFunctionHooksClientState,
  pluginName: string,
): Promise<SurfaceEnvironment> {
  const held = state.pluginSurfaces.get(pluginName)
  if (!held) {
    throw new Error(`${pluginName}: Client: the plugin is not loaded`)
  }
  const scanned = held.modules
  if (scanned.length === 0) {
    throw new Error(
      `${pluginName}: Client: the plugin loaded no surface module (its hooks module builds no Client from a literal path), so nothing can draw its Clients`,
    )
  }
  const root = held.root
  const context = createSurfaceVmContext()
  let nextId = 0
  let nextTimer = 0
  const mounts = new Map<number, MountedSurface>()
  let surfaceRuntime!: SurfaceRuntime
  surfaceRuntime = installSurfaceRuntime(
    context,
    {
      schedule: id => {
        mounts.get(id)?.host.schedule()
      },
      post: (id, text) => {
        const mount = mounts.get(id)
        if (!mount) return
        if (text.length > POST_CHARS) {
          throw new Error(
            `${pluginName}: Client ${mount.module}: post: the data serializes to ${text.length} characters, over the ${POST_CHARS} limit; not sent`,
          )
        }
        try {
          mount.host.post(JSON.parse(text) as unknown)
        } catch {
          mount.host.post(text)
        }
      },
      startTimer: (id, intervalMs) => {
        const mount = mounts.get(id)
        const timer = ++nextTimer
        if (!mount) return timer
        const cancel = mount.host.startTimer(
          Math.max(intervalMs, CLOCK_MIN_MS),
          () => {
            if (mounts.get(id)?.timers.has(timer) !== true) return
            surfaceRuntime.stage(id, 'tick', timer)
            surfaceRuntime.run()
          },
        )
        mount.timers.set(timer, cancel)
        return timer
      },
      stopTimer: (id, timer) => {
        const mount = mounts.get(id)
        mount?.timers.get(timer)?.()
        mount?.timers.delete(timer)
      },
      fault: (id, reason) => {
        const mount = mounts.get(id)
        if (!mount) {
          logForDebugging(
            `${pluginName}: Client: a promise an instance since unmounted returned was rejected: ${qre(reason)}`,
            { level: 'warn' },
          )
          return
        }
        mount.host.fault(reason)
      },
    },
    SURFACE_LIMITS,
    `${pluginName} surface`,
  )
  const loaded = new Map<
    string,
    { component: string; exports: Record<string, unknown> } | { error: Error }
  >()
  for (const item of scanned) {
    try {
      const exports = await loadSurfaceFile(
        pluginName,
        root,
        item.modulePath,
        item.source,
        context,
      )
      loaded.set(item.module, { component: item.component, exports })
    } catch (err) {
      loaded.set(item.module, {
        error: new Error(
          `${pluginName}: Client ${item.module}: the surface module did not load: ${errorMessage(err)}`,
        ),
      })
    }
  }
  return {
    mount(input) {
      const heldModule = loaded.get(input.module)
      if (!heldModule) {
        const names = [...loaded.keys()].join(', ') || 'none'
        throw new Error(
          `${pluginName}: Client ${input.module}: the plugin loaded no surface module at that path (it loaded ${names})`,
        )
      }
      if ('error' in heldModule) throw heldModule.error
      const fn = pickComponent(heldModule.exports, heldModule.component)
      if (typeof fn !== 'function') {
        throw new Error(
          `${pluginName}: Client ${input.module}: its export ${heldModule.component} is not a function (props, surface) => tree`,
        )
      }
      const id = ++nextId
      const hostTimers = new Map<number, () => void>()
      mounts.set(id, {
        module: input.module,
        host: input.host,
        timers: hostTimers,
      })
      surfaceRuntime.mount(
        id,
        fn as (props: unknown, surface: unknown) => unknown,
        cloneIntoIsolate(context, input.props),
      )
      const runStaged = (kind: string, payload?: unknown): unknown => {
        surfaceRuntime.stage(
          id,
          kind,
          payload === undefined
            ? undefined
            : cloneIntoIsolate(context, payload),
        )
        return surfaceRuntime.run()
      }
      return {
        render() {
          const json = runStaged('render')
          if (typeof json !== 'string') {
            throw new Error('the module returned no tree')
          }
          return JSON.parse(json) as unknown
        },
        setProps(next) {
          surfaceRuntime.setProps(id, cloneIntoIsolate(context, next))
        },
        resize(columns, rows) {
          surfaceRuntime.resize(id, columns, rows)
        },
        pointer(event) {
          runStaged('pointer', event)
        },
        key(event) {
          runStaged('key', event)
        },
        hasPointerListener: () => surfaceRuntime.hasListener(id, 'pointer'),
        hasKeyListener: () => surfaceRuntime.hasListener(id, 'key'),
        runHeld(handle, event) {
          runStaged('held', { handle, event })
        },
        dropHeld(handles) {
          surfaceRuntime.dropHeld(
            id,
            cloneIntoIsolate(context, handles) as number[],
          )
        },
        unmount() {
          const mount = mounts.get(id)
          if (mount) {
            for (const cancel of mount.timers.values()) cancel()
            mount.timers.clear()
            mounts.delete(id)
          }
          surfaceRuntime.unmount(id)
        },
      }
    },
  }
}

function environmentFor(
  state: SessionFunctionHooksClientState,
  plugin: string,
): Promise<SurfaceEnvironment> {
  const held = state.environments.get(plugin)
  if (held) return held.loading
  const loading = buildEnvironment(state, plugin)
  state.environments.set(plugin, { loading })
  return loading
}

function attach(record: ClientRecord): ClientInstance {
  return {
    id: record.id,
    plugin: record.plugin,
    module: record.module,
    subscribe(listener) {
      record.listeners.add(listener)
      return () => {
        record.listeners.delete(listener)
      }
    },
    getSnapshot: () => record.snapshot,
    setProps(next) {
      record.props = next
      resetUnprompted(record.state, record.plugin)
      try {
        record.surface?.setProps(next)
      } catch (err) {
        failRecord(record, errorMessage(err), 'run')
        return
      }
      paint(record)
    },
    laidOut: () => markLaidOut(record.state),
    resize(columns, rows) {
      resizeRecord(record, columns, rows)
    },
    threw(error) {
      threwRecord(record, error)
    },
    drawnAgain() {
      drawnAgainRecord(record)
    },
    pointer(event) {
      resetUnprompted(record.state, record.plugin)
      try {
        record.surface?.pointer(event)
      } catch (err) {
        failRecord(record, errorMessage(err), 'run')
      }
    },
    key(event) {
      resetUnprompted(record.state, record.plugin)
      try {
        record.surface?.key(event)
      } catch (err) {
        failRecord(record, errorMessage(err), 'run')
      }
    },
    acceptsPointer: () => record.surface?.hasPointerListener() === true,
    acceptsKeys: () => record.surface?.hasKeyListener() === true,
    runHeld(handle, event) {
      resetUnprompted(record.state, record.plugin)
      try {
        record.surface?.runHeld(handle, event)
      } catch (err) {
        failRecord(record, errorMessage(err), 'run')
      }
    },
    dropHeld(handles) {
      try {
        record.surface?.dropHeld(handles)
      } catch {
        /* gold T */
      }
    },
    release() {
      record.holders = Math.max(0, record.holders - 1)
      if (record.holders === 0 && !record.isDestroyed) {
        clearTimeout(record.destroyTimer)
        record.destroyTimer = setTimeout(() => {
          if (record.holders === 0) destroy(record)
        }, 0)
      }
    },
  }
}

function destroy(record: ClientRecord): void {
  if (record.isDestroyed) return
  record.isDestroyed = true
  clearTimeout(record.destroyTimer)
  unmountSurface(record)
  if (record.state.instances.get(record.id) === record) {
    record.state.instances.delete(record.id)
  }
}

function mountWhenReady(record: ClientRecord): void {
  record.mountGeneration += 1
  const generation = record.mountGeneration
  environmentFor(record.state, record.plugin).then(
    env => {
      if (generation !== record.mountGeneration || record.isDestroyed) return
      if (record.surface) return
      // densable ue: same throw stamp as current L() → do not remount.
      if (
        record.thrownAt !== undefined &&
        record.thrownAt ===
          clientThrowStamp(record, clientTerminalStampFor(record.state))
      ) {
        return
      }
      record.thrownAt = undefined
      try {
        record.surface = env.mount({
          module: record.module,
          props: record.props,
          host: {
            schedule: () => schedule(record),
            post: data => {
              // densable `pe`: `f.post(e.id, tgn(...), s => V(e, s.props))`
              const generation = record.mountGeneration
              runInRecordSession(record, () => {
                record.state.clientMessagePostHandler?.(
                  {
                    id: record.id,
                    plugin: record.plugin,
                    surface: record.surfaceName,
                    component: record.component,
                    requestId: record.requestId,
                    element: record.element,
                    module: record.module,
                    data,
                  },
                  reply => {
                    if (
                      record.isDestroyed ||
                      record.mountGeneration !== generation
                    ) {
                      return
                    }
                    if (
                      typeof reply !== 'object' ||
                      reply === null ||
                      Array.isArray(reply) ||
                      !Object.hasOwn(reply, 'props')
                    ) {
                      return
                    }
                    const next = (reply as { props: unknown }).props
                    record.props = next
                    resetUnprompted(record.state, record.plugin)
                    try {
                      record.surface?.setProps(next)
                    } catch (err) {
                      failRecord(record, errorMessage(err), 'run')
                      return
                    }
                    paint(record)
                  },
                )
              })
            },
            startTimer: (ms, tick) => {
              const id = setInterval(tick, Math.max(ms, CLOCK_MIN_MS))
              return () => clearInterval(id)
            },
            fault: reason => {
              if (!record.surface || record.isDestroyed) return
              const err = new Error(
                `${record.plugin}: Client ${record.module}: a promise it returned was rejected: ${scrubClientFaultReason(reason)}`,
              )
              failRecord(record, errorMessage(err), 'run')
            },
          },
        })
        record.surface.resize(record.columns, record.rows)
        paint(record)
      } catch (err) {
        failRecord(record, errorMessage(err), 'load')
      }
    },
    err => {
      if (generation !== record.mountGeneration || record.isDestroyed) return
      failRecord(record, errorMessage(err), 'load')
    },
  )
}

function createRecord(input: {
  session: Session | undefined
  state: SessionFunctionHooksClientState
  plugin: string
  surface: string
  requestId: string
  key: string
  module: string
  component: string
  props: unknown
}): ClientRecord {
  const id = clientInstanceKey(input)
  const terminalStamp = clientTerminalStampFor(input.state)
  return {
    id,
    session: input.session,
    state: input.state,
    plugin: input.plugin,
    module: input.module,
    element: input.key,
    requestId: input.requestId,
    surfaceName: input.surface,
    component: input.component,
    props: input.props,
    columns: 0,
    rows: 0,
    surface: undefined,
    held: [],
    snapshot: LOADING,
    listeners: new Set(),
    holders: 1,
    isDestroyed: false,
    isDirty: false,
    isRendering: false,
    unpromptedRenders: 0,
    renderTimer: undefined,
    mountGeneration: 0,
    destroyTimer: undefined,
    renderedAt: terminalStamp,
    thrownAt: undefined,
    terminal: terminalStamp,
    measurings: 0,
    isUnsettled: false,
    frameOutcome: 'unmeasured',
  }
}

const DETACHED: ClientInstance = {
  id: '',
  plugin: '',
  module: '',
  subscribe: () => () => undefined,
  getSnapshot: () => LOADING,
  setProps: () => undefined,
  laidOut: () => undefined,
  resize: () => undefined,
  pointer: () => undefined,
  key: () => undefined,
  acceptsPointer: () => false,
  acceptsKeys: () => false,
  threw: () => undefined,
  drawnAgain: () => undefined,
  runHeld: () => undefined,
  dropHeld: () => undefined,
  release: () => undefined,
}

export const DETACHED_CLIENT = DETACHED

/** densable `rKr.acquire`. */
export function acquirePluginClient(input: {
  plugin: string
  component?: string
  requestId?: string
  surface?: string
  key: string
  module: string
  props?: unknown
}): ClientInstance {
  const activeSession = getActiveSessionFromAls()
  const state = sessionClientStateSlot.of(
    activeSession ?? getBootstrapSession(),
  )
  const surface = input.surface ?? 'terminal'
  const requestId = input.requestId ?? 'detached'
  const id = clientInstanceKey({
    plugin: input.plugin,
    surface,
    requestId,
    key: input.key,
  })
  const held = state.instances.get(id)
  if (held !== undefined && !held.isDestroyed && held.module === input.module) {
    clearTimeout(held.destroyTimer)
    held.destroyTimer = undefined
    held.holders += 1
    held.props = input.props
    try {
      held.surface?.setProps(input.props)
    } catch {
      /* */
    }
    return attach(held)
  }
  if (held) destroy(held)
  const created = createRecord({
    session: activeSession,
    state,
    plugin: input.plugin,
    surface,
    requestId,
    key: input.key,
    module: input.module,
    component: input.component ?? 'Client',
    props: input.props,
  })
  state.instances.set(id, created)
  mountWhenReady(created)
  return attach(created)
}

export function disposePluginClients(): void {
  const state = clientState()
  if (state.measureResetTimer !== undefined) {
    clearImmediate(state.measureResetTimer)
    state.measureResetTimer = undefined
  }
  state.laidOutLive = false
  state.measurePassOvers = 0
  for (const record of [...state.instances.values()]) destroy(record)
  state.instances.clear()
  state.environments.clear()
  state.pluginSurfaces.clear()
}

const CLIENT_RELATIVE = /^\.\.?(?:\/|$)/

/** densable `Lo` — classic jsx pragma for `lin` / Bun.Transpiler. */
const SURFACE_JSX_PRAGMA = `/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
`

/** densable `ao` — loader from `KGn` / `UKe`. */
function surfaceLoaderOf(file: string): string {
  const ext = SURFACE_CODE_EXT.find(item => file.endsWith(item))
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'ts'
  if (ext === '.tsx') return 'tsx'
  if (ext === '.jsx') return 'jsx'
  return 'js'
}

type NodeStripTypeScriptTypes = (
  code: string,
  options?: { mode?: 'strip' | 'transform'; sourceUrl?: string },
) => string

function getNodeStripTypeScriptTypes(): NodeStripTypeScriptTypes | undefined {
  const candidate = (nodeModule as { stripTypeScriptTypes?: unknown })
    .stripTypeScriptTypes
  return typeof candidate === 'function'
    ? (candidate as NodeStripTypeScriptTypes)
    : undefined
}

/**
 * densable `lin` — JS files pass through; TS/JSX go through Bun.Transpiler
 * with the classic `h`/`Fragment` pragma (falling back to Node's
 * `module.stripTypeScriptTypes` for `.ts` when running outside Bun).
 */
export function transpileSurfaceSource(file: string, source: string): string {
  const loader = surfaceLoaderOf(file)
  if (loader === 'js') return source
  if (typeof Bun !== 'undefined' && typeof Bun.Transpiler === 'function') {
    const prefix = loader === 'ts' ? '' : SURFACE_JSX_PRAGMA
    const transpiler = new Bun.Transpiler({
      loader: loader as 'js' | 'jsx' | 'ts' | 'tsx',
    })
    return transpiler.transformSync(`${prefix}${source}`)
  }
  // Under real Node.js (typeof Bun === 'undefined'), transpile .ts/.tsx/.jsx
  // cleanly with bundled TypeScript (supports Node 18/20/22+ without requiring
  // Bun.Transpiler or Node 22.6 stripTypeScriptTypes).
  if (typeof Bun === 'undefined') {
    const ts = loadTypeScript()
    if (ts) {
      return ts.transpileModule(source, {
        fileName: file,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.React,
          jsxFactory: 'h',
          jsxFragmentFactory: 'Fragment',
          isolatedModules: true,
        },
      }).outputText
    }
  }
  if (loader === 'ts') {
    const stripTs = getNodeStripTypeScriptTypes()
    if (stripTs) {
      return stripTs(source, { mode: 'transform' })
    }
    throw new Error(
      `Cannot transpile TypeScript surface module "${file}" without Bun.Transpiler or Node.js stripTypeScriptTypes; precompile it to .js/.mjs`,
    )
  }
  throw new Error(
    `Cannot transpile ${loader.toUpperCase()} surface module "${file}" under Node.js without Bun.Transpiler; precompile it to .js/.mjs`,
  )
}

function tsLiteralString(
  ts: typeof import('typescript'),
  node: import('typescript').Node | undefined,
): string | undefined {
  if (!node) return undefined
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text
  }
  return undefined
}

function isTsClientCallee(
  ts: typeof import('typescript'),
  node: import('typescript').Expression | undefined,
): boolean {
  if (!node) return false
  if (ts.isIdentifier(node) && node.text === 'Client') return true
  if (ts.isStringLiteral(node) && node.text === 'Client') return true
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'Client') {
    return true
  }
  return false
}

function tsClientModuleArg(
  ts: typeof import('typescript'),
  call: import('typescript').CallExpression,
): import('typescript').Expression | undefined {
  const args = call.arguments
  if (isTsClientCallee(ts, call.expression)) return args[0]
  if (
    ts.isIdentifier(call.expression) &&
    call.expression.text === 'h' &&
    isTsClientCallee(ts, args[0])
  ) {
    return args[1]
  }
  return undefined
}

function tsModulePropertyValue(
  ts: typeof import('typescript'),
  obj: import('typescript').ObjectLiteralExpression,
): import('typescript').Expression | undefined {
  let held: import('typescript').Expression | undefined
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue
    const name = prop.name
    const isModule =
      (ts.isIdentifier(name) && name.text === 'module') ||
      (ts.isStringLiteral(name) && name.text === 'module')
    if (isModule) held = prop.initializer
  }
  return held
}

/**
 * densable `xo` — Client module path relative to the plugin root, posix.
 */
function clientModuleFromSpelled(
  spelled: string,
  file: string,
  root: string,
): string | undefined {
  if (!isRelativeSurfaceImport(spelled)) return undefined
  if (!SURFACE_CODE_EXT.some(ext => spelled.endsWith(ext))) return undefined
  const resolved = resolve(file, '..', spelled)
  const fromRoot = relative(root, resolved)
  if (
    fromRoot === '..' ||
    fromRoot.startsWith(`..${sep}`) ||
    isAbsolute(fromRoot)
  ) {
    return undefined
  }
  return fromRoot.split(sep).join('/')
}

/**
 * densable `MNo` — rewrite `Client({ module: "./board.tsx" })` literals to
 * the posix path from the plugin root using the bundled TypeScript AST
 * (correctly handles nested objects, comments, strings, and regex literals).
 */
export function rewriteClientModuleLiterals(
  source: string,
  file: string,
  root: string,
): string {
  if (!source.includes('Client')) return source
  const ts = loadTypeScript()
  if (!ts) return source

  const scriptKind = file.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : file.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : file.endsWith('.ts') || file.endsWith('.mts')
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  )
  const hits: Array<{ start: number; end: number; next: string }> = []
  const stack: import('typescript').Node[] = [sf]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (ts.isCallExpression(node)) {
      const arg = tsClientModuleArg(ts, node)
      if (arg && ts.isObjectLiteralExpression(arg)) {
        const valueNode = tsModulePropertyValue(ts, arg)
        const spelled = tsLiteralString(ts, valueNode)
        if (spelled !== undefined && valueNode !== undefined) {
          const next = clientModuleFromSpelled(spelled, file, root)
          if (next !== undefined) {
            hits.push({
              start: valueNode.getStart(sf),
              end: valueNode.getEnd(),
              next: JSON.stringify(next),
            })
          }
        }
      }
    }
    ts.forEachChild(node, child => {
      stack.push(child)
    })
  }
  if (hits.length === 0) return source
  hits.sort((a, b) => b.start - a.start)
  let out = source
  for (const hit of hits) {
    out = `${out.slice(0, hit.start)}${hit.next}${out.slice(hit.end)}`
  }
  return out
}

function isRelativeClientPath(value: string): boolean {
  return CLIENT_RELATIVE.test(value) && !value.includes('\0')
}

/**
 * densable `xo` / scan.clients: relative Client module paths from the
 * hooks file (`Client("./board")` or `module: "./board"`) parsed via
 * TypeScript AST (never matches inside comments or arbitrary string literals).
 */
export function scanClientModulePaths(source: string): string[] {
  const found = new Set<string>()
  const ts = loadTypeScript()
  if (!ts) return []
  const sf = ts.createSourceFile(
    'register.tsx',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  )
  const stack: import('typescript').Node[] = [sf]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (ts.isCallExpression(node)) {
      if (isTsClientCallee(ts, node.expression)) {
        const firstStr = tsLiteralString(ts, node.arguments[0])
        if (firstStr !== undefined && isRelativeClientPath(firstStr)) {
          found.add(firstStr)
        }
      }
    }
    if (ts.isPropertyAssignment(node)) {
      const name = node.name
      const isModule =
        (ts.isIdentifier(name) && name.text === 'module') ||
        (ts.isStringLiteral(name) && name.text === 'module')
      if (isModule) {
        const val = tsLiteralString(ts, node.initializer)
        if (val !== undefined && isRelativeClientPath(val)) {
          found.add(val)
        }
      }
    }
    ts.forEachChild(node, child => {
      stack.push(child)
    })
  }
  return [...found]
}

function componentOfSurfaceSource(source: string): string {
  if (/export\s+default\b/.test(source)) return 'default'
  const named = source.match(/export\s+function\s+([A-Z][A-Za-z0-9_]*)/)
  if (named?.[1]) return named[1]
  const constCap = source.match(/export\s+(?:const|let)\s+([A-Z][A-Za-z0-9_]*)/)
  if (constCap?.[1]) return constCap[1]
  return 'default'
}

export function loadScannedSurfaceModules(
  pluginRoot: string,
  spelled: readonly string[],
  sourceFile?: string,
): SurfaceModuleScan[] {
  const next: SurfaceModuleScan[] = []
  let realRoot: string
  try {
    realRoot = realpathSync(pluginRoot)
  } catch {
    realRoot = resolve(pluginRoot)
  }
  const sourceBaseDir =
    sourceFile !== undefined ? dirname(resolve(sourceFile)) : undefined
  for (const module of spelled) {
    if (!isRelativeClientPath(module)) continue
    const candidates = sourceBaseDir
      ? [resolve(sourceBaseDir, module), resolve(pluginRoot, module)]
      : [resolve(pluginRoot, module)]
    let modulePath: string | undefined
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue
      if (!insidePluginRoot(pluginRoot, candidate)) continue
      try {
        const realCandidate = realpathSync(candidate)
        if (!insidePluginRoot(realRoot, realCandidate)) continue
        modulePath = realCandidate
        break
      } catch {}
    }
    if (!modulePath) continue
    const source = readFileSync(modulePath, 'utf8')
    next.push({
      module,
      modulePath,
      component: componentOfSurfaceSource(source),
      source,
    })
  }
  return next
}

/**
 * densable `k.host`. Official `sn()` mints `new Ke({…})`.
 * Leftover `LaunchOptions` is official Ie @178534988.
 * Leftover `SettingsSource` is official Fe @178537943.
 * Leftover `ExtensionsConfig` is official Oe @178538900.
 * Leftover host bags Ee/He/Ue/_e/qe/We/Ge/Ne/Be landed.
 * `n()` siblings live in sessionRoot / sessionSlots. `fn`/`bn` stay UNKNOWN.
 *
 * `getReplDiffHost()` is `k.host` (one `sn()` per process). Forks share
 * `root.host`; this is not a Map-by-sessionId stand-in.
 */

import { registerDisklessProvider } from './disklessGuards.js'
import { HostSlot, RootSessionSlot } from './hostSlot.js'
import type { SessionHost, ToolsMachineInfo } from './sessionHostFactory.js'
import {
  getBootstrapSession,
  getBootstrapSessionHost,
  ofDefaultHost,
} from './sessionRoot.js'

export {
  createSessionHost,
  ExtensionsConfig,
  getUserPromptWaitingFor,
  HostClock,
  isSessionWorking,
  isUserPromptWaiting,
  type LaunchForkReplayConfig,
  LaunchOptions,
  SessionHost,
  SessionWorkingSlot,
  setSessionWorking,
  setUserPromptWaitingFor,
  SettingsSource,
  subscribeSessionWorking,
  subscribeUserPromptWaiting,
  type ToolsMachineInfo,
  UserPromptSlot,
} from './sessionHostFactory.js'

export {
  EngineStore,
  exitSessionContext,
  getActiveSessionFromAls,
  getActiveSubconversation,
  getActiveSubconversationFromAls,
  getBootstrapSession,
  getBootstrapSessionHost,
  getReplDiffHost,
  getSessionSwitchSignal,
  hasActiveSessionAls,
  HostSlot,
  isSharedBackend,
  type NewHostSessionOptions,
  ofDefaultHost,
  registerSessionContextReader,
  type RootSessionAlsContext,
  RootSessionSlot,
  resetSessionHostForTests,
  runWithNewHostSession,
  runWithSession,
  runWithSubconversationContext,
  type SessionAlsContext,
  sessionContextAls,
  setSessionOverridesGetter,
  setSharedBackendMode,
  type SubconversationAlsContext,
} from './sessionRoot.js'

function bootstrapHost(): SessionHost {
  return getBootstrapSessionHost()
}

/** densable qhe @178133390 `Fc().emit()` */
export function emitProcessEnvChange(): void {
  bootstrapHost().envChange.emit()
}

/** densable dHo @178133417 */
export function subscribeProcessEnvChange(listener: () => void): () => void {
  return bootstrapHost().envChange.subscribe(listener)
}

/** densable Mcn @179677493 */
export function markWarmSpareClaimed(): void {
  bootstrapHost().launchOptions.markWarmSpareClaimed()
}

/** densable sIo @179677540 */
export function wasWarmSpareClaimed(): boolean {
  return bootstrapHost().launchOptions.wasWarmSpareClaimed()
}

/** densable `Nt()` — LaunchOptions.diskless(), default false. */
export function isDisklessLaunch(): boolean {
  return bootstrapHost().launchOptions.diskless()
}

export function setDisklessLaunch(v: boolean): void {
  bootstrapHost().launchOptions.replaceDiskless(v)
}

const defaultHostAccessor = {
  of(host: SessionHost): SessionHost {
    return host
  },
}

/**
 * Resolves the process-root/default `SessionHost` (ignoring ALS tenant overrides).
 */
export function getDefaultSessionHost(): SessionHost {
  return ofDefaultHost(defaultHostAccessor)
}

/**
 * Official 2.1.331 #1: `isCcsTenant()` — true when the active host is a diskless CCS tenant.
 */
export function isCcsTenant(): boolean {
  return bootstrapHost().launchOptions.diskless()
}

/**
 * Official 2.1.331 #2: `isDisklessProcess()` — checks the root/default process host,
 * NOT the active ALS tenant override.
 */
export function isDisklessProcess(): boolean {
  return getDefaultSessionHost().launchOptions.diskless()
}

/** Official 2.1.331 #3: `desktopAppHostsTenant` on LaunchOptions. */
export function getDesktopAppHostsTenant(): boolean {
  return bootstrapHost().launchOptions.desktopAppHostsTenant()
}

export function setDesktopAppHostsTenant(v: boolean): void {
  bootstrapHost().launchOptions.replaceDesktopAppHostsTenant(v)
}

/** Official 2.1.331 #4: `toolsMayBeOnHost` / `toolsConfirmedOnHost` / `toolsMachine` on LaunchOptions. */
export function getToolsMayBeOnHost(): boolean {
  return bootstrapHost().launchOptions.toolsMayBeOnHost()
}

export function setToolsMayBeOnHost(v: boolean): void {
  bootstrapHost().launchOptions.replaceToolsMayBeOnHost(v)
}

export function getToolsConfirmedOnHost(): boolean {
  return bootstrapHost().launchOptions.toolsConfirmedOnHost()
}

export function setToolsConfirmedOnHost(v: boolean): void {
  bootstrapHost().launchOptions.replaceToolsConfirmedOnHost(v)
}

export function getToolsMachine(): ToolsMachineInfo | undefined {
  return bootstrapHost().launchOptions.toolsMachine()
}

export function setToolsMachine(v: ToolsMachineInfo | undefined): void {
  bootstrapHost().launchOptions.replaceToolsMachine(v)
}

/** Official 2.1.331 #5: per-host tenant MCP clients accessor fallback. */
const tenantMcpClientsAccessorByHost = new HostSlot<{
  accessor: (() => unknown) | undefined
}>(() => ({ accessor: undefined }))

export function setTenantMcpClientsAccessor(
  fn: (() => unknown) | undefined,
): void {
  tenantMcpClientsAccessorByHost.of(bootstrapHost()).accessor = fn
}

export function getMcpClientsFromAccessorOrTenant(): unknown {
  const fromSession =
    getBootstrapSession().mcpSessionWiring.clientsFromAccessor()
  if (fromSession !== undefined) {
    return fromSession
  }
  return tenantMcpClientsAccessorByHost.peek(bootstrapHost())?.accessor?.()
}

/** Official 2.1.331 #6: `hostPolicyVerdict` on SettingsSource. */
export function getHostPolicyVerdict(): boolean {
  return bootstrapHost().settingsSource.hostPolicyVerdict()
}

export function setHostPolicyVerdict(v: boolean): void {
  bootstrapHost().settingsSource.replaceHostPolicyVerdict(v)
}

/** Official 2.1.331 #7: `hostOtelState` per-host override / telemetryHandles.hostOtel(). */
const hostOtelStateOverrideByHost = new HostSlot<{
  hasOverride: boolean
  value: unknown
}>(() => ({ hasOverride: false, value: undefined }))

export function getHostOtelState(): unknown {
  const host = bootstrapHost()
  const slot = hostOtelStateOverrideByHost.peek(host)
  if (slot?.hasOverride) {
    return slot.value
  }
  return host.telemetryHandles.hostOtel()
}

export function setHostOtelState(state: unknown): void {
  const slot = hostOtelStateOverrideByHost.of(bootstrapHost())
  slot.hasOverride = true
  slot.value = state
}

/** Official 2.1.331 #8: `sdkDialogCapabilitySource` & `declareSdkDialogKinds`. */
export function declareSdkDialogKinds(
  kinds: string[] | undefined,
  source?: string,
): void {
  getBootstrapSession().surfaceCapabilities.declareDialogKinds(kinds, source)
}

export function getSdkDialogCapabilitySource(): string {
  const sc = getBootstrapSession().surfaceCapabilities
  if (sc.sdkSupportedDialogKinds() === undefined) {
    return 'none'
  }
  return sc.sdkSupportedDialogKindsSource() ?? 'none'
}

/** Official 2.1.331 #9: `sdkPerTaskStopAffordance` on SurfaceCapabilities. */
export function getSdkPerTaskStopAffordance(): boolean {
  return Boolean(
    getBootstrapSession().surfaceCapabilities.sdkPerTaskStopAffordance(),
  )
}

export function setSdkPerTaskStopAffordance(v: boolean): void {
  getBootstrapSession().surfaceCapabilities.declarePerTaskStopAffordance(v)
}

/** Official 2.1.331 #10: `hostRendersChromeSetupOffer` per-host capability. */
const hostRendersChromeSetupOfferByHost = new HostSlot<{ value: boolean }>(
  () => ({ value: false }),
)

export function getHostRendersChromeSetupOffer(): boolean {
  return hostRendersChromeSetupOfferByHost.peek(bootstrapHost())?.value ?? false
}

export function setHostRendersChromeSetupOffer(v: boolean): void {
  hostRendersChromeSetupOfferByHost.of(bootstrapHost()).value = v
}

/** Official 2.1.331 #11: `sdkHostLeftCallUnanswered` per-root-session flag. */
const sdkHostLeftCallUnansweredBySession = new RootSessionSlot<{
  value: boolean
}>(() => ({ value: false }))

export function hasSdkHostLeftCallUnanswered(): boolean {
  return (
    sdkHostLeftCallUnansweredBySession.peek(getBootstrapSession())?.value ??
    false
  )
}

export function markSdkHostLeftCallUnanswered(v = true): void {
  sdkHostLeftCallUnansweredBySession.of(getBootstrapSession()).value = v
}

/** Official 2.1.331 #12: `gatewayHostHeldStrict` per-host Set (trailing `.` stripped). */
const gatewayHostHeldStrictByHost = new HostSlot<Set<string>>(() => new Set())

function normalizeGatewayHostName(host: string): string {
  return host.trim().toLowerCase().replace(/\.+$/, '')
}

export function isGatewayHostHeldStrict(host: string): boolean {
  const set = gatewayHostHeldStrictByHost.peek(bootstrapHost())
  if (!set) return false
  return set.has(normalizeGatewayHostName(host))
}

export function holdGatewayHostStrict(host: string): void {
  const normalized = normalizeGatewayHostName(host)
  if (!normalized) return
  gatewayHostHeldStrictByHost.of(bootstrapHost()).add(normalized)
}

export function releaseGatewayHost(host: string): void {
  const set = gatewayHostHeldStrictByHost.peek(bootstrapHost())
  if (!set) return
  set.delete(normalizeGatewayHostName(host))
}

/** Official 2.1.331 #13: `gatewayRequiredByHostPolicy` per-host reader callback. */
const gatewayRequiredByHostPolicyByHost = new HostSlot<{
  reader: ((host: string) => boolean) | undefined
}>(() => ({ reader: undefined }))

export function setGatewayRequiredByHostPolicyReader(
  reader: ((host: string) => boolean) | undefined,
): void {
  gatewayRequiredByHostPolicyByHost.of(bootstrapHost()).reader = reader
}

export function isGatewayRequiredByHostPolicy(host: string): boolean {
  const reader = gatewayRequiredByHostPolicyByHost.peek(bootstrapHost())?.reader
  return reader ? Boolean(reader(host)) : false
}

/** Official 2.1.331 #14: derive whether a print session is single-shot. */
export function deriveSingleShotPrintSession({
  hasStreamingInput,
  sdkUrl,
}: {
  hasStreamingInput?: boolean
  sdkUrl?: string | null
}): boolean {
  return !hasStreamingInput && !sdkUrl
}

/** Official 2.1.331 #15: wire diskless provider at module init. */
registerDisklessProvider({
  isDiskless: isDisklessLaunch,
  isDisklessProcess,
})

/**
 * Official `Kr().teleportedSessionIds` @181213749 — host-keyed `HostSlot<Set<string>>`
 * (`var ano = new z(() => new i); function Kr() { return ano.of(U().host) }`).
 */
const teleportedSessionIdsByHost = new HostSlot<Set<string>>(() => new Set())

export function getHostTeleportedSessionIds(): Set<string> {
  return teleportedSessionIdsByHost.of(bootstrapHost())
}

/**
 * Official 325 `T1o.installStoppedByPerson` / `Pzi` (#1913) — host-injected
 * predicate distinguishing whether a stopped background agent was explicitly
 * stopped by a person vs interrupted by a cloud service disconnect.
 */
type StoppedByPersonPredicate = (agentId: string) => boolean
const stoppedByPersonByHost = new WeakMap<object, StoppedByPersonPredicate>()

export function installStoppedByPerson(
  predicate: StoppedByPersonPredicate,
): void {
  const host = bootstrapHost()
  if (stoppedByPersonByHost.has(host)) {
    throw new Error('A stoppedByPerson question is already installed')
  }
  stoppedByPersonByHost.set(host, predicate)
}

export function getStoppedByPerson(): StoppedByPersonPredicate | undefined {
  return stoppedByPersonByHost.get(bootstrapHost())
}

/**
 * Determine if `agentId` was explicitly stopped by a person (`#1913`).
 * When a host installs a `stoppedByPerson` predicate (e.g. cloud session host),
 * delegate to it so service interruptions are not misclassified as user stops;
 * otherwise fall back to the local `taskStoppedByUser` flag.
 */
export function isAgentStoppedByPerson(
  agentId: string,
  taskStoppedByUser: boolean | undefined,
): boolean {
  const predicate = getStoppedByPerson()
  if (predicate !== undefined) {
    try {
      return predicate(agentId)
    } catch {
      return Boolean(taskStoppedByUser)
    }
  }
  return taskStoppedByUser === true
}

export function resetStoppedByPersonForTests(): void {
  stoppedByPersonByHost.delete(bootstrapHost())
}

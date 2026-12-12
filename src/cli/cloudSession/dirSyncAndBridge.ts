import { getOauthAccountInfo } from 'src/utils/auth.js'
import { getOriginalCwd } from 'src/bootstrap/state.js'
import { findGitRoot } from 'src/utils/git.js'
import { errorMessage } from 'src/utils/errors.js'
import { logForDebugging } from 'src/utils/debug.js'
import { sleep } from 'src/utils/sleep.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import { HostSlot, getBootstrapSessionHost } from '../../utils/sessionHost.js'
import { isTrustedDeviceActiveForOrg } from '../../bridge/trustedDevice.js'
import { isViolinWoodEnabledSync, isViolinWoodEnabled } from '../violinWood.js'
import { pollRemoteSessionEvents } from 'src/utils/teleport.js'
import {
  noteBridgeTrustedDevicesRequired,
  logDeviceBridgeStarted,
} from '../deviceBridgeRegister.js'
import {
  deviceBridgeRejectKey,
  logDeviceBridgeLivenessEvent,
  logDeviceBridgeTransportEvent,
  remoteToolsBridgeBaseUrl,
  type DeviceBridgeLivenessEvent,
  type DeviceBridgeTransportEvent,
} from '../deviceBridgeLogs.js'
import {
  RemoteToolsBridgeClient,
  resolveRemoteToolsTransportMode,
  type RemoteToolsBridgeClientOptions,
} from '../../services/tools/remoteToolsTransport.js'
import { isCloudEgressAllowed } from './cliOptions.js'
import { cloudDeviceDisplayName } from './consentAndDialogs.js'
import type { HeadlessCloudNotice } from './controlRouting.js'
import { resolveBindAccount } from './printAndBindPreflight.js'

/**
 * densable `ht` @202413000 — remoteFileMode. Catch → `"unspecified"`.
 */
export async function remoteFileMode(
  gitRoot?: string,
  lookup?: (root?: string) => Promise<string>,
): Promise<string> {
  try {
    if (gitRoot === undefined && lookup === undefined) return 'unspecified'
    return await (lookup ?? (async () => 'unspecified'))(gitRoot)
  } catch {
    return 'unspecified'
  }
}

export const DIR_SYNC_NOT_SEEDED =
  'File sync is not running for this session here: this process did not seed it from this checkout, so it has nothing to keep in sync'

export const DIR_SYNC_CUT_SHORT =
  'File sync setup was interrupted: the cloud session starts without your local changes; they go up when you next open this session from this directory.'

export const DIR_SYNC_CUT_BEFORE_ARMED =
  'File sync setup was interrupted before it began: the cloud session starts without your local changes and will not sync with this directory. Start a new cloud session here to sync.'

export const DIR_SYNC_LOOKUP_FAILED_LINE =
  "File sync is not on for this session here: this machine could not check whether it set the session's sync up."

export const DIR_SYNC_NOT_ARMED_LINE =
  'File sync is not on for this session from this directory: the session was not seeded and armed here.'

/** densable `yn` @202414080 */
export function dirSyncState(opts: {
  dirSync?: { sync: { state: () => Record<string, unknown> } }
  fileMode?: string
}): Record<string, unknown> {
  if (opts.dirSync !== undefined) return opts.dirSync.sync.state()
  return opts.fileMode === 'container_sync'
    ? { state: 'off', reason: 'not_seeded', message: DIR_SYNC_NOT_SEEDED }
    : { state: 'off', reason: 'not_opted_in' }
}

/** densable `mt` @202414430 */
export function dirSyncArmedExtras(
  e: Record<string, unknown>,
): Record<string, unknown> {
  if (e.state !== 'armed') return {}
  return {
    ...(e.firstUpload != null && { first_upload: e.firstUpload }),
    ...(e.syncedFiles != null && { synced_files: e.syncedFiles }),
    ...(e.writerElsewhere === true && { other_window: true }),
    ...(e.muted === true && { muted: true }),
    ...(e.direction !== undefined &&
      e.direction !== 'pending' && { direction: e.direction }),
  }
}

/** densable `He` @202414262 */
export function directorySyncEnvelope(opts: {
  dirSync?: {
    sync: { state: () => Record<string, unknown> }
    createFacts?: { origin?: string }
  }
  fileMode: string
}): Record<string, unknown> {
  const s = dirSyncState(opts)
  return {
    state: s.state,
    ...('reason' in s && s.reason !== undefined && { reason: s.reason }),
    ...('message' in s && s.message !== undefined && { message: s.message }),
    ...dirSyncArmedExtras(s),
    ...(opts.dirSync?.createFacts?.origin === 'upload' && {
      started_from_upload: true,
    }),
    file_mode: opts.fileMode,
    file_mode_source: 'stored',
  }
}

export type DirSyncPendingSeed = {
  state: () => 'started' | 'done' | 'cut' | 'arming' | string
  completion: Promise<unknown>
  abort?: AbortController
  cancel?: () => void
  cutShortLine?: string
  cutBeforeArmedLine?: string
}

const pendingDirSyncSeedsHostSlot = new HostSlot<
  Map<string, DirSyncPendingSeed>
>(() => new Map())

export function takePendingDirSyncSeed(
  sessionId: string,
): DirSyncPendingSeed | null {
  const seeds = pendingDirSyncSeedsHostSlot.of(getBootstrapSessionHost())
  const h = seeds.get(sessionId) ?? null
  if (h) seeds.delete(sessionId)
  return h
}

export function notePendingDirSyncSeed(
  sessionId: string,
  seed: DirSyncPendingSeed,
): void {
  pendingDirSyncSeedsHostSlot.of(getBootstrapSessionHost()).set(sessionId, seed)
}

/** densable `wn` @202414900 */
export const DIR_SYNC_SEED_WAIT_MS = 5000

/**
 * densable `_n` @202413423 — wait for pending dir-sync seed at exit.
 * No engine → takePendingSeed null → return.
 */
export async function waitDirSyncSeedAtExit(
  sessionId: string,
  abort: AbortController = new AbortController(),
  timeoutMs = DIR_SYNC_SEED_WAIT_MS,
  seams?: { takePendingSeed?: (id: string) => DirSyncPendingSeed | null },
): Promise<HeadlessCloudNotice | undefined> {
  const h = (seams?.takePendingSeed ?? takePendingDirSyncSeed)(sessionId)
  if (h === null) return
  const cancelSeed = (): void => {
    abort.abort()
    if (h.abort && h.abort !== abort) h.abort.abort()
    h.cancel?.()
  }
  const g = h.state()
  if (g !== 'started' && g !== 'done') cancelSeed()
  let v = false
  try {
    v = await Promise.race([
      h.completion.then(() => true),
      sleep(timeoutMs).then(() => false),
    ])
  } catch {
    v = false
  }
  switch (h.state()) {
    case 'started':
      if (!v) {
        logForDebugging(
          `[headlessCloud] the directory-sync seed was still uploading after ${timeoutMs}ms; cancelling it`,
        )
      }
      cancelSeed()
      return {
        level: 'warning',
        text: h.cutShortLine ?? DIR_SYNC_CUT_SHORT,
      }
    case 'cut':
      logEvent('tengu_feature_bad', {
        feature_name:
          'ccr_dir_sync_seed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code:
          'cut_at_exit' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return {
        level: 'warning',
        text: h.cutShortLine ?? DIR_SYNC_CUT_SHORT,
      }
    case 'done':
      return
    default:
      if (g !== 'arming') return
      logEvent('tengu_feature_bad', {
        feature_name:
          'ccr_dir_sync_seed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code:
          'cut_at_exit' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return {
        level: 'warning',
        text: h.cutBeforeArmedLine ?? DIR_SYNC_CUT_BEFORE_ARMED,
      }
  }
}

/** gold `Z` @196039748 — `engine.line` for `created_empty_unfilled`. */
export const DIR_SYNC_CREATED_EMPTY_UNFILLED_LINE =
  "This cloud session was created empty and never received this project directory's files, so messages from here are kept on this machine, not sent to it. Start a new cloud session from this directory."

/** gold `OCo` @182124584 — `engine.line` for `engine_declined`. */
export const DIR_SYNC_ENGINE_DECLINED_LINE =
  'File sync is switched off on this machine by CLAUDE_CODE_DIR_SYNC_ENGINE, so this session does not sync here now; unset it and open the session again to resume.'

/** gold `N0t` @182124391 — `engine.line` for `engine_unsupported`. */
export const DIR_SYNC_ENGINE_UNSUPPORTED_LINE =
  'File sync is off for this session here: its local record was written by a sync engine this version of Claude Code does not have. Start a new cloud session from this directory to sync it.'

/** gold `Me` attach `ccr_dir_sync_pull` reasons — no FS engine takes these paths. */
export const CCR_DIR_SYNC_PULL_ATTACH_CREATED_EMPTY_UNFILLED =
  'attach_created_empty_unfilled'

export const CCR_DIR_SYNC_PULL_ATTACH_ENGINE_DECLINED = 'attach_engine_declined'

export const CCR_DIR_SYNC_PULL_ATTACH_ENGINE_UNSUPPORTED =
  'attach_engine_unsupported'

export const CCR_DIR_SYNC_PULL_ATTACH_FOLDER_RECORD_UNREADABLE =
  'attach_folder_record_unreadable'

export type LaptopDirSyncStoppedReason =
  | 'created_empty_unfilled'
  | 'engine_declined'
  | 'engine_unsupported'
  | 'arm_failed'
  | 'store_unreadable'

export type LaptopDirSyncAttachHandle = {
  sessionId: string
  gitRoot: string
  boundToThisMachine: Promise<boolean>
  createFacts: undefined
  engine: {
    kind: 'stopped'
    reason: LaptopDirSyncStoppedReason
    line: string
    level?: 'info'
  }
}

function logCcrDirSyncPull(
  reason: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
): void {
  logEvent('ccr_dir_sync_pull', { reason })
}

/**
 * gold `Me` @196043887 `attachLaptopDirSyncSession`.
 * gold `es()` off → return; no git root → return; `j4(D)!=="container_sync"` → return.
 * No FS engine: `container_sync` → gold `$Ce()` false `R(...)` stopped
 * `engine_declined` (`OCo`), not silent undefined. KEEP: no amati, no fake bind.
 */
export async function attachLaptopDirSyncSession(opts: {
  sessionId: string
  boundToThisMachine: boolean | Promise<boolean>
  woodOn?: boolean
  cwd?: string
  fileMode?: string
  remoteFileMode?: (gitRoot?: string) => Promise<string>
}): Promise<LaptopDirSyncAttachHandle | undefined> {
  // gold `es()` @180782505
  if (!(opts.woodOn ?? isViolinWoodEnabledSync())) return
  const launchFolder = opts.cwd ?? getOriginalCwd()
  const gitRoot = findGitRoot(launchFolder)
  if (gitRoot === null) return
  const fileMode =
    opts.fileMode ?? (await remoteFileMode(gitRoot, opts.remoteFileMode))
  if (fileMode !== 'container_sync') return
  logCcrDirSyncPull(
    CCR_DIR_SYNC_PULL_ATTACH_ENGINE_DECLINED as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  )
  void opts.boundToThisMachine
  return {
    sessionId: opts.sessionId,
    gitRoot,
    boundToThisMachine: Promise.resolve(false),
    createFacts: undefined,
    engine: {
      kind: 'stopped',
      reason: 'engine_declined',
      line: DIR_SYNC_ENGINE_DECLINED_LINE,
      level: 'info',
    },
  }
}

export const LATEST_EVENTS_PAGE = 5

/**
 * densable `PJ`/`hPe` wrap on poll host.
 * Gold hits `/events` desc; local uses `pollRemoteSessionEvents`.
 */
export type LatestCloudEventsPage = {
  events: Array<{ sequenceNum?: number; payload?: unknown }>
  newestSequenceNum?: number
  hasMore?: boolean
  droppedRows?: number
  lastEventId: string | null
}

/**
 * densable `hPe` wrap on poll host — do not copy PJ compositor.
 * Gold `hPe(e,1,{reportFeatureHealth:!1})`; local uses `pollRemoteSessionEvents`.
 */
export async function fetchLatestCloudEvents(
  sessionId: string,
  limit = LATEST_EVENTS_PAGE,
  opts?: { reportFeatureHealth?: boolean },
): Promise<LatestCloudEventsPage | null> {
  try {
    const page = await pollRemoteSessionEvents(sessionId, null, {
      skipMetadata: true,
    })
    const events = page.newEvents.slice(-limit).map((payload, i, arr) => {
      const fromEnd = arr.length - 1 - i
      const seq =
        page.lastEventId !== null && Number.isFinite(Number(page.lastEventId))
          ? Number(page.lastEventId) - fromEnd
          : undefined
      return { sequenceNum: seq, payload }
    })
    const newest =
      page.lastEventId !== null && Number.isFinite(Number(page.lastEventId))
        ? Number(page.lastEventId)
        : events.at(-1)?.sequenceNum
    return {
      events,
      newestSequenceNum: newest,
      lastEventId: page.lastEventId,
    }
  } catch {
    if (opts?.reportFeatureHealth !== false) {
      logEvent('tengu_feature_bad', {
        feature_name:
          'assistant_history_load' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code:
          'http_error' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    }
    return null
  }
}

/**
 * densable `Cn` @202441657 — `hPe(e,1)`. Throw `the session history`.
 */
export async function newestCloudEventSequence(
  sessionId: string,
  fetchPage: typeof fetchLatestCloudEvents = fetchLatestCloudEvents,
): Promise<number> {
  const n = await fetchPage(sessionId, 1, {
    reportFeatureHealth: false,
  })
  if (n === null) throw new Error('the session history could not be read')
  const s = n.newestSequenceNum ?? n.events.at(-1)?.sequenceNum
  if (s) return s
  if (n.events.length > 0 || n.hasMore || (n.droppedRows ?? 0) > 0) {
    throw new Error('the newest event could not be read')
  }
  return 0
}

/**
 * densable `createServingReadiness` wrap — already-ready latch for xgt.
 */
export function createServingReadiness(): {
  whenReady: () => Promise<void>
  ready: () => void
} {
  let resolve: () => void = () => {}
  const p = new Promise<void>(r => {
    resolve = r
  })
  let done = false
  return {
    whenReady: () => p,
    ready: () => {
      if (done) return
      done = true
      resolve()
    },
  }
}

const DEVICE_BRIDGE_SKIPPED_EGRESS =
  '[deviceBridge] skipped: non-essential egress disabled, non-first-party provider, or remote sessions policy-denied'

const DEVICE_BRIDGE_SKIPPED_TRUSTED =
  '[deviceBridge] skipped: the bridge cannot check a device proof and trusted devices are required or unknown'

const DEVICE_BRIDGE_GATE_OFF = '[deviceBridge] stopping: the gate turned off'

const DEVICE_BRIDGE_SKIPPED_OAUTH_ENV =
  '[deviceBridge] skipped: no device bridge for this OAuth environment'

/**
 * Official 2.1.337 `G` & `x` (`chunk-48tw24h1.js`): coalescing transport and
 * liveness event dispatchers for the device bridge. Deduplicates repeated
 * reject/close/failure events via `deviceBridgeRejectKey` and resets on
 * `'authenticated'`, forwarding to `logDeviceBridgeTransportEvent` /
 * `logDeviceBridgeLivenessEvent`.
 */
export function createDeviceBridgeEventDispatchers(): {
  onTransportEvent: (event: DeviceBridgeTransportEvent) => void
  onLivenessEvent: (event: DeviceBridgeLivenessEvent) => void
} {
  const seenRejectKeys = new Set<string>()
  let reconnectExhaustedLogged = false

  return {
    onTransportEvent: event => {
      if (event.kind === 'authenticated') {
        seenRejectKeys.clear()
        reconnectExhaustedLogged = false
        logDeviceBridgeTransportEvent(event)
        return
      }
      const key = deviceBridgeRejectKey(event)
      if (key === undefined || seenRejectKeys.has(key)) {
        return
      }
      seenRejectKeys.add(key)
      logDeviceBridgeTransportEvent(event)
    },
    onLivenessEvent: event => {
      if (event.kind === 'reconnect_exhausted') {
        if (reconnectExhaustedLogged) return
        reconnectExhaustedLogged = true
      }
      logDeviceBridgeLivenessEvent(event)
    },
  }
}

/**
 * Official 2.1.337 `Ye` (`chunk-48tw24h1.js`): construct a configured
 * `RemoteToolsBridgeClient` using `remoteToolsBridgeBaseUrl()` and the
 * coalescing `deviceBridgeLogs` event dispatchers. Returns `undefined` when no
 * bridge base URL is configured for the active OAuth environment.
 */
export function createDeviceBridgeClient(
  opts: Omit<
    RemoteToolsBridgeClientOptions,
    'url' | 'onTransportEvent' | 'onLivenessEvent'
  > & {
    getBridgeBaseUrl?: () => string | undefined
    onTransportEvent?: (event: DeviceBridgeTransportEvent) => void
    onLivenessEvent?: (event: DeviceBridgeLivenessEvent) => void
  } = {},
): RemoteToolsBridgeClient | undefined {
  const baseUrl = (opts.getBridgeBaseUrl ?? remoteToolsBridgeBaseUrl)()
  if (baseUrl === undefined) {
    logForDebugging(DEVICE_BRIDGE_SKIPPED_OAUTH_ENV)
    return undefined
  }
  const dispatchers = createDeviceBridgeEventDispatchers()
  const {
    getBridgeBaseUrl: _ignoreGetter,
    onTransportEvent,
    onLivenessEvent,
    ...rest
  } = opts
  return new RemoteToolsBridgeClient({
    ...rest,
    url: baseUrl,
    onTransportEvent: event => {
      dispatchers.onTransportEvent(event)
      onTransportEvent?.(event)
    },
    onLivenessEvent: event => {
      dispatchers.onLivenessEvent(event)
      onLivenessEvent?.(event)
    },
  })
}

type DeviceBridgeBindAccount =
  | { status: 'missing' }
  | { status: 'mismatch' }
  | { status: 'resolved'; accountUuid: string; source: 'stored' | 'env' }

function defaultDeviceBridgeBindAccount(): DeviceBridgeBindAccount {
  return resolveBindAccount({
    storedAccountUuid: getOauthAccountInfo()?.accountUuid,
    hostAccountUuid: process.env.CLAUDE_CODE_ACCOUNT_UUID,
  })
}

/**
 * densable `xgt` @200247956 skip-path wrap — no laptop compositor / device-key.
 * Gold: !Wd → false; !Moe log; bridge+tMr log; no org/account
 * `tengu_device_bridge_skipped`; start `account_source`; stop/mute/gate_off.
 */
export function startLaptopRegistration(opts: {
  sessionId: string
  deviceId?: string
  transport?: 'bridge' | 'auto'
  getBridgeBaseUrl?: () => string | undefined
  isEnabled?: () => Promise<boolean>
  isEgressAllowed?: () => boolean
  isBridgeRefused?: () => boolean
  orgUuid?: string
  getAccount?: () => Promise<DeviceBridgeBindAccount>
  isMuted?: () => boolean
  isStillEnabled?: () => boolean
}): {
  started: Promise<boolean>
  stop: (reason?: string) => Promise<void>
  dispatchers: ReturnType<typeof createDeviceBridgeEventDispatchers>
} {
  let r = false
  let E = false
  const n = resolveRemoteToolsTransportMode({ requested: opts.transport })
  const dispatchers = createDeviceBridgeEventDispatchers()
  const started = (async () => {
    const readiness = createServingReadiness()
    readiness.ready()
    const waitStarted = performance.now()
    await readiness.whenReady()
    const U = Math.round(performance.now() - waitStarted)
    const V = await (opts.isEnabled ?? isViolinWoodEnabled)().catch(() => false)
    if (!V) return false
    const T = opts.isEgressAllowed ?? isCloudEgressAllowed
    if (!T()) {
      logForDebugging(DEVICE_BRIDGE_SKIPPED_EGRESS)
      return false
    }
    if (r) return false
    if (
      n === 'bridge' &&
      (opts.isBridgeRefused ?? isTrustedDeviceActiveForOrg)()
    ) {
      logForDebugging(DEVICE_BRIDGE_SKIPPED_TRUSTED)
      noteBridgeTrustedDevicesRequired()
      return false
    }
    if (n === 'bridge') {
      const bridgeUrl = (opts.getBridgeBaseUrl ?? remoteToolsBridgeBaseUrl)()
      if (bridgeUrl === undefined) {
        logForDebugging(DEVICE_BRIDGE_SKIPPED_OAUTH_ENV)
        return false
      }
    }
    const A = await (
      opts.getAccount ?? (async () => defaultDeviceBridgeBindAccount())
    )()
    const I = opts.orgUuid ?? getOauthAccountInfo()?.organizationUuid
    if (!I || A.status !== 'resolved') {
      logEvent('tengu_device_bridge_skipped', {
        missing_org: (I === undefined) as never,
        missing_account: (A.status === 'missing') as never,
        account_mismatch: (A.status === 'mismatch') as never,
      })
      logForDebugging(
        `[deviceBridge] skipped: ${I ? `account ${A.status}` : 'no org'}`,
      )
      return false
    }
    let re = false
    const L = (opts.isMuted ?? (() => false))()
    if (L !== re) {
      re = L
      logForDebugging(
        `[deviceBridge] serving ${L ? 'muted' : 'unmuted'} by the emergency switch`,
      )
      logEvent('tengu_device_bridge_muted', { muted: L as never })
    }
    const be = opts.isStillEnabled ?? (() => isViolinWoodEnabledSync())
    if (!be()) {
      logForDebugging(DEVICE_BRIDGE_GATE_OFF)
      return false
    }
    if (r) return false
    E = true
    // gold i("tengu_device_bridge_started", {account_source, transport, redial, readiness_wait_ms})
    logDeviceBridgeStarted({
      account_source: A.source,
      transport: n,
      redial: false,
      readiness_wait_ms: U,
    })
    return true
  })()
  return {
    started,
    dispatchers,
    stop: async (reason?: string) => {
      r = true
      if (E) {
        logEvent('tengu_device_bridge_stopped', {
          reason: (reason ??
            'stop') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
      }
    },
  }
}

const DEVICE_BRIDGE_DID_NOT_START =
  'the device bridge did not start (gate off or account not fully configured); the session stays bound without laptop tools'

/**
 * densable `Vo` @202432032 — laptop device-bridge wrap via `mn`/`xgt`/`ht`.
 */
export async function startLaptopDeviceBridge(opts: {
  sessionId: string
  deviceId?: string
  dirSync?: unknown
  started?: boolean
  remoteFileMode?: (gitRoot?: string) => Promise<string>
  deviceDisplayName?: () => string
}): Promise<{
  fileMode: string
  displayName: string
  started: boolean
  stop: (reason?: string) => Promise<void>
}> {
  const fileMode = await (opts.remoteFileMode ?? remoteFileMode)()
  const displayName = (opts.deviceDisplayName ?? cloudDeviceDisplayName)()
  const registration = startLaptopRegistration({
    sessionId: opts.sessionId,
    deviceId: opts.deviceId,
  })
  const started =
    opts.started === true || (await registration.started.catch(() => false))
  if (!started) {
    logForDebugging(`[headlessCloud] ${DEVICE_BRIDGE_DID_NOT_START}`)
  }
  logEvent('tengu_remote_headless_laptop_linked', {
    sync_state:
      'off' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    file_mode:
      fileMode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    has_dir_sync: (opts.dirSync !== undefined) as never,
  })
  void opts.deviceId
  return { fileMode, displayName, started, stop: registration.stop }
}

/** densable `Jo` @202438808 */
export const DIR_SYNC_ELSEWHERE_LINE =
  "File sync for this session was set up from another directory on this machine: edits here are not uploaded, and Claude's changes are not written here."

export type DirSyncLookup =
  | { handle: { sync: { state: () => Record<string, unknown> } } }
  | {
      handle: undefined
      why:
        | 'lookup_failed'
        | 'elsewhere'
        | 'not_armed_here'
        | 'elsewhere_unknown'
        | 'not_looked'
    }

/**
 * densable `ei` @202439251 — lookup_failed / elsewhere / not_armed_here.
 */
export function dirSyncLookupState(
  e: DirSyncLookup,
  n?: string,
): Record<string, unknown> {
  if (e.handle === undefined) {
    switch (e.why) {
      case 'lookup_failed':
        return {
          state: 'off',
          reason: 'lookup_failed',
          message: DIR_SYNC_LOOKUP_FAILED_LINE,
        }
      case 'elsewhere':
        return {
          state: 'off',
          reason: 'seeded_elsewhere',
          message: DIR_SYNC_ELSEWHERE_LINE,
        }
      case 'not_armed_here':
      case 'elsewhere_unknown':
      case 'not_looked':
        return n === 'container_sync'
          ? {
              state: 'off',
              reason: 'not_seeded',
              message: DIR_SYNC_NOT_ARMED_LINE,
            }
          : { state: 'off', reason: 'not_opted_in' }
    }
  }
  const s = e.handle.sync.state()
  return {
    state: s.state,
    ...('reason' in s && { reason: s.reason }),
    ...('message' in s && { message: s.message }),
    ...dirSyncArmedExtras(s),
  }
}

/**
 * densable `oi` @202440611 — attach dir-sync lookup wrap.
 * Wood off / no host → `not_looked`. Me handle → `{handle}`.
 * Wood+host and Me undefined → `lookup_failed` (no FS engine).
 */
export async function attachDirSyncLookup(opts: {
  sessionId: string
  boundToThisMachine: boolean | Promise<boolean>
  sessionHost?: unknown
  woodOn?: boolean
}): Promise<
  | { handle: unknown; why?: undefined }
  | {
      handle: undefined
      why:
        | 'not_looked'
        | 'elsewhere'
        | 'elsewhere_unknown'
        | 'lookup_failed'
        | 'not_armed_here'
      line?: string
    }
> {
  const wood = opts.woodOn ?? isViolinWoodEnabledSync()
  if (!wood || opts.sessionHost === undefined) {
    return { handle: undefined, why: 'not_looked' }
  }
  const attached = await attachLaptopDirSyncSession({
    sessionId: opts.sessionId,
    boundToThisMachine: opts.boundToThisMachine,
    woodOn: wood,
  })
  if (attached !== undefined) return { handle: attached }
  logForDebugging(
    `[headlessCloud] directory-sync lookup failed: no laptop dir-sync engine`,
    { level: 'warn' },
  )
  void opts.boundToThisMachine
  return { handle: undefined, why: 'lookup_failed' }
}

/** densable `ii` @202441900 */
export const HEADLESS_CLOUD_STREAM_POSITION_RETRY_MS = 500

/**
 * densable `Tn`/`Cn` @202441256 — stream position from poll host.
 * Gold retries once after 500ms; wrap uses `pollRemoteSessionEvents` lastEventId.
 */
export async function readCloudStreamPosition(
  sessionId: string,
  opts?: { latestSequenceNum?: number; positionRetryMs?: number },
): Promise<number> {
  if (opts?.latestSequenceNum !== undefined) return opts.latestSequenceNum
  const retryMs =
    opts?.positionRetryMs ?? HEADLESS_CLOUD_STREAM_POSITION_RETRY_MS
  const read = async (): Promise<number> => {
    const page = await pollRemoteSessionEvents(sessionId, null, {
      skipMetadata: true,
    })
    const last = page.lastEventId
    if (last !== null && last !== undefined && last !== '') {
      const n = Number(last)
      if (Number.isFinite(n)) return n
    }
    if (page.newEvents.length > 0) {
      throw new Error('the newest event could not be read')
    }
    return 0
  }
  try {
    return await read()
  } catch (err) {
    logForDebugging(
      `[headlessCloud] stream position unreadable, retrying once: ${errorMessage(err)}`,
    )
    await sleep(retryMs)
    return read()
  }
}

type CloudTurnEvent = {
  source?: string
  payload?: { type?: string; parent_tool_use_id?: string }
}

/** densable `Ko` @202431620 */
export function classifyCloudTurnEvents(
  events: CloudTurnEvent[],
): 'over' | 'under_way' | undefined {
  for (const n of [...events].reverse()) {
    if (n.payload?.parent_tool_use_id) continue
    if (n.source === 'worker') {
      if (n.payload?.type === 'result') return 'over'
      if (n.payload?.type === 'assistant') return 'under_way'
    } else if (n.payload?.type === 'user') {
      return 'under_way'
    }
  }
  return undefined
}

/** densable `vn=50` / `Uo=5` @202415600 */
const CLOUD_TURN_PAGE = 50

const CLOUD_TURN_PAGES = 5

/**
 * densable `$o` @202431372 — turn-in-flight. Wrap: poll pages, Ko on payloads.
 */
export async function cloudTurnInFlight(
  sessionId: string,
): Promise<boolean | undefined> {
  try {
    let cursor: string | null = null
    for (let h = 1; h <= CLOUD_TURN_PAGES; h += 1) {
      const page = await pollRemoteSessionEvents(sessionId, cursor, {
        skipMetadata: true,
      })
      const events: CloudTurnEvent[] = page.newEvents.map(ev => ({
        source: 'worker',
        payload: ev as { type?: string; parent_tool_use_id?: string },
      }))
      const g = classifyCloudTurnEvents(events)
      if (g !== undefined) return g === 'under_way'
      if (!page.lastEventId || page.newEvents.length < CLOUD_TURN_PAGE) return
      cursor = page.lastEventId
    }
    return
  } catch {
    return
  }
}

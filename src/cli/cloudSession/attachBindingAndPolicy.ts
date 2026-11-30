import { getOauthAccountInfo } from 'src/utils/auth.js'
import { hostname } from 'os'
import { getOriginalCwd } from 'src/bootstrap/state.js'
import { errorMessage } from 'src/utils/errors.js'
import { logForDebugging } from 'src/utils/debug.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import {
  isRepositoryTrustPollEnabled,
  isViolinBassbarEnabledSync,
  isViolinWoodEnabled,
  isSettingsToCloudEnabled,
} from '../violinWood.js'
import type { PermissionMode } from '../../types/permissions.js'
import { isSubprocessEnvScrubEnabled } from '../spareClaim.js'
import { getMainLoopModel } from '../../utils/model/model.js'
import { fetchSession } from 'src/utils/teleport/api.js'
import { oZe } from '../deviceBind.js'
import { unattendedServingConsentCopy } from '../unattendedServingCopy.js'
import { formatCloudSessionId, isCloudEgressAllowed } from './cliOptions.js'
import {
  parseHeadlessCloudPermissionMode,
  storedHomeSettingsConsent,
  type HeadlessCloudDialogs,
  CLOUD_SYNC_CONSENT_KIND,
  dirSyncConsentCopy,
  CLOUD_SYNC_CONSENT_RESULTS,
  CLOUD_SYNC_CONSENT_DEFAULT,
  UNATTENDED_SERVING_CONSENT_KIND,
} from './consentAndDialogs.js'
import type {
  HeadlessCloudNotice,
  HeadlessCloudNotApplied,
} from './controlRouting.js'
import { resolveBindAccount } from './printAndBindPreflight.js'
import {
  coalescedSessionPoll,
  repositoryTrustFromSession,
} from './boundCreateAndTrust.js'

/**
 * densable `TXn` @202294745 — registerDevice after bound.
 * No xgt compositor: logs gold strings, no-ops stop.
 */
export function registerAttachDevice(opts: {
  sessionId: string
  binding: Promise<AttachDeviceBinding>
}): {
  stop: () => Promise<void>
  notice: Promise<string | undefined>
} {
  let d = false
  const notice = opts.binding.then(
    n => {
      if (d || n.status !== 'bound') return
      return undefined
    },
    n => {
      logForDebugging(
        `[deviceBind] attach binding failed unexpectedly: ${errorMessage(n)}`,
      )
      return undefined
    },
  )
  void opts.sessionId
  return {
    notice,
    stop: async () => {
      d = true
    },
  }
}

/** densable `vjt` @191774191 */
export function cloudSessionEnvelope(opts: {
  sessionId: string
  viewUrl: string
  device: unknown
  directorySync: unknown
  repositoryTrust?: unknown
}): {
  id: string
  view_url: string
  device: unknown
  directory_sync: unknown
  client_version: 1
  repository_trust?: unknown
} {
  return {
    id: formatCloudSessionId(opts.sessionId),
    view_url: opts.viewUrl.slice(0, 200),
    device: opts.device,
    directory_sync: opts.directorySync,
    client_version: 1,
    ...(opts.repositoryTrust !== undefined && {
      repository_trust: opts.repositoryTrust,
    }),
  }
}

/**
 * densable `rXe` @200268932 — repository-trust poll when S9 (wood∧bridgepin).
 */
export function startRepositoryTrustPoll(opts: {
  sessionId: string
  enabled?: boolean
}):
  | {
      current: () => unknown
      refresh: (force?: { force?: boolean }) => Promise<unknown>
      stop: () => void
    }
  | undefined {
  if (!(opts.enabled ?? isRepositoryTrustPollEnabled())) return
  const poll = coalescedSessionPoll({
    read: async () => {
      const s = await fetchSession(opts.sessionId)
      return repositoryTrustFromSession(s)
    },
  })
  void poll.refresh()
  return {
    current: poll.current,
    refresh: poll.refresh,
    stop: () => undefined,
  }
}

export function mergeOpenedCloudSessionNotices<
  T extends { kind: string; notices?: HeadlessCloudNotice[] },
>(
  opened: T,
  report: {
    notices: HeadlessCloudNotice[]
    entries: HeadlessCloudNotApplied[]
  },
): T {
  if (opened.kind !== 'opened' || report.entries.length === 0) return opened
  return {
    ...opened,
    notices: [...(opened.notices ?? []), ...report.notices],
  }
}

/**
 * densable `si` @202440350 — wrap `getCutoffDate`. Missing host / throw → unknown.
 */
export async function retentionCutoffSweep(): Promise<
  { kind: 'never' } | { kind: 'unknown' } | { kind: 'before'; before: Date }
> {
  try {
    const host = (await import('../../utils/cleanup.js')) as {
      getCutoffDate?: () => Date | null
      getRetentionCutoff?: () => Date | null
    }
    const e = host.getCutoffDate ?? host.getRetentionCutoff
    if (e === undefined) return { kind: 'unknown' }
    const n = e()
    return n === null ? { kind: 'never' } : { kind: 'before', before: n }
  } catch (err) {
    logForDebugging(
      `[headlessCloud] retention cutoff unreadable: ${errorMessage(err)}`,
      { level: 'warn' },
    )
    return { kind: 'unknown' }
  }
}

/** densable `Qn` @202312108 */
export function separateCopyCutoffAllows(
  createdAt: string,
  sweep:
    | { kind: 'never' }
    | { kind: 'unknown' }
    | { kind: 'before'; before: Date },
): boolean {
  switch (sweep.kind) {
    case 'never':
      return true
    case 'unknown':
      return false
    case 'before': {
      const s = Date.parse(createdAt)
      return Number.isFinite(s) && s - 86400000 > sweep.before.getTime()
    }
  }
}

/** densable `At` @202312176 */
export function dirSyncNotArmedHere(opts: { ownRecord?: boolean }): {
  handle: undefined
  why: 'not_armed_here'
  noRecordOnThisMachine?: true
} {
  return {
    handle: undefined,
    why: 'not_armed_here',
    ...(opts.ownRecord !== true && { noRecordOnThisMachine: true as const }),
  }
}

/** densable `Mt` @202312065 — serveOnly `separate_copy`. */
export function serveOnlySeparateCopy(opts: {
  serveOnly: boolean
  lookup: { handle?: unknown; why?: string; noRecordOnThisMachine?: boolean }
  sessionBefore?: { boundDeviceId?: string; createdAt: string }
  sweep:
    | { kind: 'never' }
    | { kind: 'unknown' }
    | { kind: 'before'; before: Date }
}): 'separate_copy' | undefined {
  return opts.serveOnly &&
    opts.lookup.handle === undefined &&
    opts.lookup.why === 'not_armed_here' &&
    opts.lookup.noRecordOnThisMachine === true &&
    opts.sessionBefore !== undefined &&
    opts.sessionBefore.boundDeviceId === undefined &&
    separateCopyCutoffAllows(opts.sessionBefore.createdAt, opts.sweep)
    ? 'separate_copy'
    : undefined
}

/** densable `Go` @202431901 — bare create needs a prompt. */
export function cloudBarePromptPresent(
  prompt: string | ReadonlyArray<{ type?: string; text?: unknown }>,
): boolean {
  if (typeof prompt === 'string') return prompt.trim() !== ''
  return prompt.some(
    n =>
      n.type !== 'text' || (typeof n.text === 'string' && n.text.trim() !== ''),
  )
}

/** gold `_kr` wrap — Yo linkPreparationOverlapOn. */
export function isLinkPreparationOverlapOn(): boolean {
  return isViolinBassbarEnabledSync()
}

/**
 * densable `qt` @202326531 — bare create teleport payload.
 * `staysAttached:!1` (EVo/zo staysAttached:!0 is `headlessCloudTeleportPayload`).
 */
export function headlessCloudBareTeleportPayload(args: {
  prompt: string
  promptUuid: string
  currentBranch?: string
  poolOnBranch?: string | null
  poolRef?: string | null
  title?: string
  permissionMode?: PermissionMode
  model?: string
}): {
  initialMessage: string
  initialMessageUuid: string
  source: 'remote'
  branchName: string | undefined
  branchFromHead: boolean
  title: string | undefined
  reuseOutcomeBranch: string | undefined
  explicitRef: string | undefined
  permissionMode: PermissionMode | undefined
  model: string | undefined
  allowBundle: true
  staysAttached: false
} {
  const n = args.poolOnBranch ?? args.poolRef ?? undefined
  return {
    initialMessage: args.prompt,
    initialMessageUuid: args.promptUuid,
    source: 'remote',
    branchName: (n ?? args.currentBranch) || undefined,
    branchFromHead: n === undefined,
    title: args.title,
    reuseOutcomeBranch: args.poolOnBranch ?? undefined,
    explicitRef: n,
    permissionMode: args.permissionMode,
    model: args.model,
    allowBundle: true,
    staysAttached: false,
  }
}

export type AttachDeviceBinding =
  | { status: 'disabled' }
  | { status: 'not_applicable' }
  | { status: 'created_unbound'; reason: string }
  | { status: 'bound'; deviceId: string }
  | { status: 'unbound'; reason: string }

/** densable `CVo` @202293200 */
export function sessionBindingSnapshot(session: {
  session_status: string
  bound_device_uuid?: string
}): { archived: boolean; boundDeviceId: string | undefined } {
  return {
    archived: session.session_status === 'archived',
    boundDeviceId: session.bound_device_uuid,
  }
}

/** densable `bge` @182146003 */
export const DEVICE_BIND_REASON_LINE: Record<string, string> = {
  egress: 'device traffic is disallowed here, or that check failed',
  account: 'no stored claude.ai login on this machine (run /login)',
  session_unreadable:
    'the session could not be read to check its binding (re-attach to retry)',
  other_device:
    'this session is bound to another device (a different machine or config directory)',
  session_unbound: 'this session was created without a device binding',
  device_tools_off: 'device tools are switched off for this client',
  trusted_devices_off:
    'trusted devices are not switched on for this account, so this machine has no device token to bind with',
}

export function deviceBindReasonLine(reason: string): string {
  return DEVICE_BIND_REASON_LINE[reason] ?? reason
}

/** densable `psn` @182145563 */
export function createdUnboundReasonLine(reason: string): string {
  return reason === 'trusted_devices_off'
    ? `This session began unbound (no sync-back or local commands): ${deviceBindReasonLine(reason)}`
    : `Start a new session to attach this machine; this one began unbound (no sync-back or local commands): ${deviceBindReasonLine(reason)}`
}

/**
 * densable `ti` @202439753 — bind status map bound/not_applicable/created_unbound.
 */
export function attachBindingKind(
  e: AttachDeviceBinding,
): 'bound' | 'none' | 'unknown' | 'elsewhere' {
  switch (e.status) {
    case 'bound':
      return 'bound'
    case 'not_applicable':
    case 'created_unbound':
      return 'none'
    case 'unbound':
      return e.reason === 'session_unreadable' ? 'unknown' : 'elsewhere'
    case 'disabled':
      return 'unknown'
  }
}

/**
 * densable `De` @202440286 — `{status:"unbound", reason, message}`.
 */
export function unboundDeviceEnvelope(reason: string): {
  status: 'unbound'
  reason: string
  message: string
} {
  return {
    status: 'unbound',
    reason,
    message: deviceBindReasonLine(reason),
  }
}

/**
 * densable `ni` @202439974 — `{status, device_id}`.
 */
export function attachBindingEnvelope(
  e: AttachDeviceBinding,
):
  | { status: 'bound'; device_id: string }
  | { status: 'unbound'; reason: string; message: string } {
  switch (e.status) {
    case 'bound':
      return { status: 'bound', device_id: e.deviceId }
    case 'unbound':
      return unboundDeviceEnvelope(e.reason)
    case 'created_unbound':
      return {
        status: 'unbound',
        reason: 'session_unbound',
        message: createdUnboundReasonLine(e.reason),
      }
    case 'not_applicable':
      return unboundDeviceEnvelope('session_unbound')
    case 'disabled':
      return unboundDeviceEnvelope('device_tools_off')
  }
}

/** densable `w_n` @202293280 */
export function isAttachBound(
  binding: Promise<AttachDeviceBinding>,
): Promise<boolean> {
  return binding.then(
    o => o.status === 'bound',
    () => false,
  )
}

/**
 * densable `kXn` @202292639 — attach resolveBinding.
 * No local device-key id (`oZe`) → `no_device_here` unless seams inject one.
 */
export async function resolveAttachDeviceBinding(opts: {
  sessionId: string
  session: Promise<{ archived: boolean; boundDeviceId?: string }>
  isEnabled?: () => Promise<boolean>
  isEgressAllowed?: () => boolean
  getAccount?: () => Promise<
    | { status: 'missing' }
    | { status: 'mismatch' }
    | { status: 'resolved'; accountUuid: string; source: 'stored' | 'env' }
  >
  readLocalDeviceId?: (accountUuid: string) => Promise<string | undefined>
  readUnboundCreateReason?: (sessionId: string) => Promise<string | undefined>
}): Promise<AttachDeviceBinding> {
  const o = opts.session.then(
    r => ({ read: true as const, session: r }),
    r => ({ read: false as const, error: r }),
  )
  if (!(await (opts.isEnabled ?? isViolinWoodEnabled)().catch(() => false))) {
    return { status: 'disabled' }
  }
  const d = await o
  if (!d.read) return { status: 'unbound', reason: 'session_unreadable' }
  if (d.session.archived) return { status: 'disabled' }
  if (d.session.boundDeviceId === undefined) {
    const r = await (opts.readUnboundCreateReason ?? (async () => undefined))(
      opts.sessionId,
    ).catch(() => undefined)
    logEvent('tengu_device_bind_attach', {
      outcome:
        'session_unbound' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      created_here: (r !== undefined) as never,
    })
    return r === undefined
      ? { status: 'not_applicable' }
      : { status: 'created_unbound', reason: r }
  }
  let s: boolean
  try {
    s = (opts.isEgressAllowed ?? isCloudEgressAllowed)()
  } catch {
    s = false
  }
  if (!s) return { status: 'unbound', reason: 'egress' }
  const n = await (
    opts.getAccount ??
    (async () =>
      resolveBindAccount({
        storedAccountUuid: getOauthAccountInfo()?.accountUuid,
        hostAccountUuid: process.env.CLAUDE_CODE_ACCOUNT_UUID,
      }))
  )()
  if (n.status === 'missing') return { status: 'unbound', reason: 'account' }
  if (n.status === 'mismatch') {
    return { status: 'unbound', reason: 'account_mismatch' }
  }
  const a = await (opts.readLocalDeviceId ?? (accountUuid => oZe(accountUuid)))(
    n.accountUuid,
  ).then(
    r => ({ read: true as const, deviceId: r?.toLowerCase() }),
    r => ({ read: false as const, error: r }),
  )
  if (!a.read) return { status: 'unbound', reason: 'local_device_unreadable' }
  if (a.deviceId === undefined) {
    return { status: 'unbound', reason: 'no_device_here' }
  }
  if (a.deviceId !== d.session.boundDeviceId.toLowerCase()) {
    return { status: 'unbound', reason: 'other_device' }
  }
  logEvent('tengu_device_bind_attach', {
    outcome:
      'bound' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  return { status: 'bound', deviceId: a.deviceId }
}

export type CloudSettingsBag = {
  permissions?: { defaultMode?: string }
}

/**
 * densable `Pe` @179172928 — settings defaultMode when claimable.
 */
export function settingsDefaultPermissionMode(
  settings: CloudSettingsBag,
): PermissionMode | undefined {
  const raw = settings.permissions?.defaultMode
  if (raw == null) return
  const n = parseHeadlessCloudPermissionMode(raw === 'manual' ? 'default' : raw)
  if (n == null) return
  return n
}

/**
 * densable `ocn` @179173067.
 */
export function considerSettingsPermissionMode(opts: {
  gateOn: boolean
  permissionModeTyped: boolean
  dangerouslySkipPermissions?: boolean
  scrubbed?: boolean
  settings: CloudSettingsBag
}): {
  considered: boolean
  settingsDefaultModePresent: boolean
  settingsDefault: PermissionMode | undefined
  permissionMode: PermissionMode | undefined
} {
  const l =
    !opts.permissionModeTyped &&
    !opts.dangerouslySkipPermissions &&
    !opts.scrubbed
  const m = l ? settingsDefaultPermissionMode(opts.settings) : undefined
  return {
    considered: opts.gateOn && l,
    settingsDefaultModePresent: opts.settings.permissions?.defaultMode != null,
    settingsDefault: m,
    permissionMode: opts.gateOn ? m : undefined,
  }
}

/**
 * densable `bjt` @191881566 — 283 body is `action:"none"`.
 */
export function decideHeadlessCloudPermissionMode(opts: {
  explicitMode?: PermissionMode
  droppedMode?: boolean
  pinnedDefault?: boolean
  settingsMode?: PermissionMode
  settingsModeForwardable?: boolean
}): { permissionMode: PermissionMode | undefined; action: 'none' } {
  const r = opts.droppedMode === true
  const i = opts.explicitMode
  const d = opts.pinnedDefault === true
  const a = opts.settingsMode
  const l = opts.settingsModeForwardable === true
  const h = !r && (i === undefined || (d && i === 'default'))
  return {
    permissionMode: h ? (l ? a : undefined) : i,
    action: 'none',
  }
}

export type HeadlessCloudModelGate = {
  model: string
  explicitMode: PermissionMode | undefined
  decision: { permissionMode: PermissionMode | undefined; action: 'none' }
}

/**
 * densable `$e` @202325567.
 */
export function headlessCloudModelGate(
  args: {
    permissionModeCli?: string
    forwardHomeSettings?: boolean
    homeSettingsConsent?: 'forward' | null
    effectiveModel?: string
  },
  opts: {
    settingsToCloudEnabled: boolean
    settings: CloudSettingsBag
    hostFillsDefault: boolean
  },
): HeadlessCloudModelGate {
  const g =
    opts.settingsToCloudEnabled &&
    args.forwardHomeSettings !== false &&
    (args.homeSettingsConsent ?? storedHomeSettingsConsent()) === 'forward'
  const v = considerSettingsPermissionMode({
    gateOn: g,
    permissionModeTyped: args.permissionModeCli !== undefined,
    dangerouslySkipPermissions: false,
    scrubbed: isSubprocessEnvScrubEnabled(),
    settings: opts.settings,
  })
  const w = args.effectiveModel ?? getMainLoopModel()
  const E = parseHeadlessCloudPermissionMode(args.permissionModeCli)
  const D = decideHeadlessCloudPermissionMode({
    explicitMode: E,
    droppedMode: args.permissionModeCli !== undefined && E === undefined,
    pinnedDefault:
      opts.hostFillsDefault && args.permissionModeCli !== 'default',
    settingsMode: v.settingsDefault,
    settingsModeForwardable: g,
  })
  return { model: w, explicitMode: E, decision: D }
}

/**
 * densable `SB` @180782560 — `Wd()&&u()`; `u` is `tengu_violin_strad`.
 */
export async function settingsToCloudEnabled(): Promise<boolean> {
  return isSettingsToCloudEnabled()
}

export type DirSyncConsentNotice = {
  level: 'notice'
  text: string
}

/**
 * densable `on` @202404312 — dir-sync consent. No dialogs → [].
 */
export async function promptDirSyncConsent(opts: {
  dialogs?: HeadlessCloudDialogs
  explicitRef?: { revision: string; flag: string }
  storageV5?: unknown
  signal?: AbortSignal
  seams?: {
    flagOn?: () => Promise<boolean>
  }
}): Promise<DirSyncConsentNotice[]> {
  const surface =
    'sdk_host' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  try {
    const flagOn = opts.seams?.flagOn ?? isViolinWoodEnabled
    if (opts.dialogs === undefined || !(await flagOn().catch(() => false))) {
      return []
    }
    if (!opts.dialogs.kinds.has(CLOUD_SYNC_CONSENT_KIND)) {
      logEvent('tengu_dir_sync_mode_prompt_skipped', {
        reason:
          'host_undeclared' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        surface,
      })
      return []
    }
    const copy = dirSyncConsentCopy({ folder: getOriginalCwd() })
    if (copy === null) {
      logEvent('tengu_dir_sync_mode_prompt_skipped', {
        reason:
          'unsendable_path' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        surface,
      })
      return []
    }
    const { answer, answered } = await opts.dialogs.request(
      {
        kind: CLOUD_SYNC_CONSENT_KIND,
        result: CLOUD_SYNC_CONSENT_RESULTS,
        default: CLOUD_SYNC_CONSENT_DEFAULT,
      },
      copy,
      { signal: opts.signal },
    )
    if (!answered) return []
    const mapped = answer === 'sync' ? 'container_sync' : answer
    logEvent('tengu_dir_sync_mode_prompt', {
      choice:
        mapped as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      surface,
    })
    return []
  } catch {
    return []
  }
}

/**
 * densable `rn` @202405874 — unattended serving consent. No dialogs → return.
 */
export async function promptUnattendedServingConsent(opts: {
  dialogs?: HeadlessCloudDialogs
  permissionMode?: PermissionMode
  signal?: AbortSignal
  seams?: {
    servingOn?: () => boolean
    gateOn?: () => Promise<boolean>
    forbiddenBySettings?: () => boolean
    readConsent?: () => Promise<'unset' | 'accepted' | 'declined'>
    writeConsent?: (choice: 'accepted' | 'declined') => Promise<boolean>
  }
}): Promise<void> {
  const surface =
    'desktop' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  const emit = (action: string) => {
    logEvent('tengu_served_unattended_consent', {
      action:
        action as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      surface,
    })
  }
  try {
    const servingOn = opts.seams?.servingOn ?? (() => true)
    const gateOn = opts.seams?.gateOn ?? isViolinWoodEnabled
    const forbidden = opts.seams?.forbiddenBySettings ?? (() => false)
    if (
      opts.dialogs === undefined ||
      (opts.permissionMode !== 'auto' &&
        opts.permissionMode !== 'bypassPermissions') ||
      !servingOn() ||
      !(await gateOn().catch(() => false)) ||
      forbidden()
    ) {
      return
    }
    const stored = (await opts.seams?.readConsent?.()) ?? 'unset'
    if (stored !== 'unset') return
    if (!opts.dialogs.kinds.has(UNATTENDED_SERVING_CONSENT_KIND)) {
      emit('unsupported_surface')
      return
    }
    emit('shown')
    const { answer, answered } = await opts.dialogs.request(
      { kind: UNATTENDED_SERVING_CONSENT_KIND },
      unattendedServingConsentCopy(hostname()),
      { signal: opts.signal },
    )
    if (!answered || answer === 'not_now') {
      emit('not_now')
      return
    }
    const choice = answer === 'accept' ? 'accepted' : 'declined'
    emit(choice)
    const written = await opts.seams?.writeConsent?.(choice)
    if (written === false) {
      logForDebugging(
        '[headlessCloud] unattended-serving answer not saved; asked again next launch',
        { level: 'warn' },
      )
    }
  } catch (err) {
    logForDebugging(
      `[headlessCloud] unattended-serving question abandoned: ${errorMessage(err)}`,
    )
  }
}

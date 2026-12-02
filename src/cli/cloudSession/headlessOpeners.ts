import { getOauthAccountInfo } from 'src/utils/auth.js'
import { randomUUID } from 'crypto'
import { setAutoCompactWindowSurface } from 'src/bootstrap/state.js'
import { getBranch } from 'src/utils/git.js'
import { errorMessage, TeleportOperationError } from 'src/utils/errors.js'
import { logForDebugging } from 'src/utils/debug.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import { isEventualHavenEnabledSync } from '../violinWood.js'
import { getSettings_DEPRECATED } from '../../utils/settings/settings.js'
import { teleportToRemote } from 'src/utils/teleport.js'
import { fetchSession } from 'src/utils/teleport/api.js'
import { reportRemoteCreateSessionError } from '../cloudCreateError.js'
import { startAttachSync as beginAttachSync } from '../attachDirSync.js'
import {
  logRemoteHeadlessFeatureBad,
  cloudSessionViewUrl,
  formatCloudSessionId,
} from './cliOptions.js'
import {
  type HeadlessCloudHostArgs,
  hostedServeDialogsGateOn,
  openingPermissionModeRequests,
} from './consentAndDialogs.js'
import type { HeadlessCloudNotice } from './controlRouting.js'
import {
  bindPreflight,
  cloudBindUnavailableError,
  cloudBranchMode,
  headlessCloudTeleportPayload,
} from './printAndBindPreflight.js'
import {
  withHeadlessCloudAuth,
  createDeviceBindingBag,
  linkForServing,
} from './authAndServeLink.js'
import { askHostDeviceMcpConsent } from './deviceMcpConsent.js'
import {
  attachDirSyncLookup,
  startLaptopDeviceBridge,
  readCloudStreamPosition,
  cloudTurnInFlight,
} from './dirSyncAndBridge.js'
import {
  promptDirSyncConsent,
  settingsToCloudEnabled,
  headlessCloudModelGate,
  type CloudSettingsBag,
  promptUnattendedServingConsent,
  sessionBindingSnapshot,
  resolveAttachDeviceBinding,
  isAttachBound,
  startRepositoryTrustPoll,
  registerAttachDevice,
  isLinkPreparationOverlapOn,
  serveOnlySeparateCopy,
  dirSyncNotArmedHere,
  cloudBarePromptPresent,
  headlessCloudBareTeleportPayload,
} from './attachBindingAndPolicy.js'
import {
  type HeadlessCloudOpenerResult,
  type HeadlessCloudSessionHost,
  headlessCloudFeatures,
  readAutoCompactWindowSurface,
  headlessCloudServeOnlyFeatures,
} from './hostPolicyAndHelpers.js'
import { startHeadlessCloudSession } from './headlessHost.js'

async function openHeadlessCloudCreate(
  args: HeadlessCloudHostArgs,
): Promise<HeadlessCloudOpenerResult> {
  try {
    const bind = await bindPreflight()
    if (bind !== undefined) {
      logRemoteHeadlessFeatureBad('bind_unavailable', { reason: bind })
      return { kind: 'failed', message: cloudBindUnavailableError(bind) }
    }
    const syncNotices = await promptDirSyncConsent({
      dialogs: args.dialogs,
      explicitRef: args.poolOnBranch
        ? { revision: args.poolOnBranch, flag: '--on-branch' }
        : args.poolRef
          ? { revision: args.poolRef, flag: '--ref' }
          : undefined,
      storageV5: args.storageV5,
    })
    const settingsCloud = await settingsToCloudEnabled().catch(() => false)
    const gate = headlessCloudModelGate(args, {
      settingsToCloudEnabled: settingsCloud,
      settings: getSettings_DEPRECATED() as CloudSettingsBag,
      hostFillsDefault: true,
    })
    if (gate.decision.action !== 'none') {
      logEvent('tengu_remote_model_gate_hint', {
        entry_point:
          'cloud_headless' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        permission_mode: (gate.explicitMode ??
          'unset') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        action: gate.decision
          .action as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    }
    await promptUnattendedServingConsent({
      dialogs: args.dialogs,
      permissionMode: gate.decision.permissionMode,
    })
    const currentBranch = (await getBranch()) || undefined
    logEvent('tengu_remote_create_session', {
      has_initial_prompt:
        'false' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      entry_point:
        'cloud_headless' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      branch_mode: cloudBranchMode(
        args.poolOnBranch,
        args.poolRef,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    const payload = headlessCloudTeleportPayload(
      {
        ...args,
        customSystemPrompt: args.systemPrompt,
      },
      currentBranch,
    )
    const bundleNotices: HeadlessCloudNotice[] = []
    const opened = await withHeadlessCloudAuth(async () => {
      const abort = new AbortController()
      const binding = createDeviceBindingBag(getOauthAccountInfo()?.accountUuid)
      const created = await teleportToRemote({
        initialMessage: payload.initialMessage,
        signal: abort.signal,
        source: payload.source,
        branchName: payload.branchName,
        title: payload.title,
        description: args.remote || undefined,
        reuseOutcomeBranch: payload.reuseOutcomeBranch,
        explicitRef: payload.explicitRef,
        appendSystemPrompt: payload.appendSystemPrompt,
        customSystemPrompt: payload.customSystemPrompt,
        appendSubagentSystemPrompt: payload.appendSubagentSystemPrompt,
        allowBundle: payload.allowBundle,
        seedDirSync: payload.seedDirSync,
        staysAttached: payload.staysAttached,
        forwardHomeSettings: payload.forwardHomeSettings,
        homeSettingsConsent: payload.homeSettingsConsent,
        deviceBinding: {
          onBound: binding.onBound,
          onUnbound: binding.onUnbound,
        },
        model: gate.model,
        permissionMode: gate.decision.permissionMode,
        onBundleNotice: text => {
          bundleNotices.push({ level: 'notice', text })
        },
      })
      if (!created) {
        return reportRemoteCreateSessionError({
          aborted: abort.signal.aborted,
          branchMode: cloudBranchMode(args.poolOnBranch, args.poolRef),
          entryPoint: 'cloud_headless',
        })
      }
      const te = binding.snapshot()
      // Gold zo archives when bind compositor reports unbound. Local Qre has
      // no Far key / POST /device — do not fake onBound(sessionId) and do not
      // archive a session that was never offered a bind.
      if (te.status === 'unbound') abort.abort()
      logEvent('tengu_remote_create_session_success', {
        session_id:
          created.id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        entry_point:
          'cloud_headless' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        branch_mode: cloudBranchMode(
          args.poolOnBranch,
          args.poolRef,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        home_seed_started: (created.homeSeed !== undefined
          ? 'true'
          : 'false') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ...(args.homeSettingsConsent && {
          home_settings_host_consent:
            args.homeSettingsConsent as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
      })
      if (te.status === 'unbound') {
        logRemoteHeadlessFeatureBad('unbound', {
          reason: te.reason ?? 'no_device_key',
        })
      }
      return {
        kind: 'opened' as const,
        sessionId: created.id,
        notices: [...syncNotices, ...bundleNotices],
        bound: te.status === 'bound',
      }
    })
    return opened
  } catch (error) {
    logRemoteHeadlessFeatureBad('open_threw')
    return {
      kind: 'failed',
      message: `Error: ${errorMessage(error) || 'Unable to open the cloud session'}`,
    }
  }
}

function archivedCloudSessionMessage(sessionId: string): string {
  return `Error: cloud session ${sessionId} is archived and cannot accept new messages. View it at ${cloudSessionViewUrl(sessionId)}`
}

async function openHeadlessCloudAttach(
  args: HeadlessCloudHostArgs,
  sessionId: string,
  serveOnly: boolean,
): Promise<HeadlessCloudOpenerResult> {
  let trust: ReturnType<typeof startRepositoryTrustPoll> | undefined
  let registration: ReturnType<typeof registerAttachDevice> | undefined
  let bridge: Awaited<ReturnType<typeof startLaptopDeviceBridge>> | undefined
  let disposed = false
  const disposeHandles = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    await Promise.resolve(bridge?.stop('attach_exit')).catch(() => undefined)
    await Promise.resolve(registration?.stop()).catch(() => undefined)
    trust?.stop()
  }
  try {
    logEvent('tengu_remote_attach_session', {
      session_id:
        sessionId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      entry_point:
        'cloud_headless' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    void (await settingsToCloudEnabled().catch(() => false))
    if (serveOnly) {
      const linked = await linkForServing({
        sessionId,
        serveOnly: true,
      })
      if (!linked.ok) {
        return { kind: 'failed', message: linked.message }
      }
      void (await hostedServeDialogsGateOn().catch(() => false))
    }
    const fetched = await fetchSession(sessionId).then(
      session => ({ session }),
      (error: unknown) => ({ error }),
    )
    let preflight:
      | {
          archived: boolean
          awaitsAnswer: boolean
          unreadable: boolean
          snapshot: { archived: boolean; boundDeviceId?: string }
          createdAt?: string
          startupFailure?: string
          busy: boolean
          refused?: undefined
        }
      | { refused: string }
    if ('session' in fetched) {
      preflight = {
        archived: fetched.session.session_status === 'archived',
        awaitsAnswer: fetched.session.session_status === 'requires_action',
        unreadable: false,
        snapshot: sessionBindingSnapshot(fetched.session),
        createdAt: fetched.session.created_at,
        startupFailure: fetched.session.startup_failure,
        busy: fetched.session.session_status === 'running',
      }
    } else if (fetched.error instanceof TeleportOperationError) {
      preflight = {
        refused: fetched.error.formattedMessage || fetched.error.message,
      }
    } else {
      logForDebugging(
        `[headlessCloud] attach preflight failed (continuing via the stream): ${errorMessage(fetched.error)}`,
      )
      preflight = {
        archived: false,
        awaitsAnswer: false,
        unreadable: true,
        snapshot: { archived: false, boundDeviceId: undefined },
        createdAt: undefined,
        startupFailure: undefined,
        busy: false,
      }
    }
    if ('refused' in preflight) {
      logRemoteHeadlessFeatureBad('attach_refused')
      return {
        kind: 'failed',
        message: `Error: ${(preflight.refused ?? '').slice(0, 300)}`,
      }
    }
    if (preflight.archived) {
      logEvent('tengu_remote_attach_session_rejected', {
        reason:
          'archived' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        entry_point:
          'cloud_headless' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      logRemoteHeadlessFeatureBad('attach_archived')
      return {
        kind: 'failed',
        message: archivedCloudSessionMessage(sessionId),
      }
    }
    if (preflight.unreadable) {
      logRemoteHeadlessFeatureBad('attach_session_unreadable')
    }
    if (preflight.awaitsAnswer) {
      return {
        kind: 'failed',
        message: `Error: cloud session ${sessionId} is waiting on a question; answer it where it was asked (${cloudSessionViewUrl(sessionId)}) before sending it another message.`,
      }
    }
    const binding = resolveAttachDeviceBinding({
      sessionId,
      session: Promise.resolve(preflight.snapshot),
    })
    const bound = await isAttachBound(binding)
    trust = startRepositoryTrustPoll({ sessionId })
    const dirSync = await attachDirSyncLookup({
      sessionId,
      boundToThisMachine: bound,
      sessionHost: args.storageV5,
    })
    if (dirSync.handle === undefined && dirSync.why === 'lookup_failed') {
      logRemoteHeadlessFeatureBad('attach_dir_sync_lookup_failed')
    }
    const mcpConsent = await askHostDeviceMcpConsent({ dialogs: args.dialogs })
    const mcpConsentRefusedUnsaved = mcpConsent === 'refusal_unsaved'
    if (
      serveOnly &&
      dirSync.handle === undefined &&
      dirSync.why === 'not_armed_here'
    ) {
      beginAttachSync({
        sessionId,
        boundToThisMachine: bound,
        sessionHost: args.storageV5,
      })
    }
    const resolved = await binding
    registration = registerAttachDevice({
      sessionId,
      binding: Promise.resolve(resolved),
    })
    bridge = await startLaptopDeviceBridge({
      sessionId,
      deviceId: resolved.status === 'bound' ? resolved.deviceId : undefined,
      dirSync: dirSync.handle,
    })
    void isLinkPreparationOverlapOn()
    void isEventualHavenEnabledSync()
    try {
      await readCloudStreamPosition(sessionId)
    } catch (error) {
      await disposeHandles()
      logRemoteHeadlessFeatureBad('attach_stream_position')
      return {
        kind: 'failed',
        message: `Error: could not read where cloud session ${formatCloudSessionId(sessionId)}'s stream stands (${errorMessage(error).slice(0, 200)}).`,
      }
    }
    const folderRelation = serveOnlySeparateCopy({
      serveOnly,
      lookup: dirSyncNotArmedHere({}),
      sessionBefore:
        preflight.createdAt !== undefined
          ? {
              createdAt: preflight.createdAt,
              boundDeviceId: preflight.snapshot.boundDeviceId,
            }
          : undefined,
      sweep: { kind: 'unknown' },
    })
    return {
      kind: 'opened',
      sessionId,
      bound: resolved.status === 'bound',
      ...(mcpConsentRefusedUnsaved && { mcpConsentRefusedUnsaved: true }),
      dispose: disposeHandles,
      openingRequests: openingPermissionModeRequests(args.permissionModeCli, {
        serveOnly,
      }),
      ...(folderRelation && { folderRelation }),
      notices: [
        ...(serveOnly
          ? [
              {
                level: 'notice' as const,
                text: 'serve-only attach honours attachServeRequest',
              },
            ]
          : []),
        ...(dirSync.why === 'elsewhere' && dirSync.line
          ? [{ level: 'warning' as const, text: dirSync.line }]
          : []),
      ],
    }
  } catch (error) {
    await disposeHandles()
    logRemoteHeadlessFeatureBad('attach_stream_position')
    return {
      kind: 'failed',
      message: `Error: could not read where cloud session ${sessionId}'s stream stands (${errorMessage(error)}).`,
    }
  }
}

/** gold `EVo` @202420586 — `runHeadlessCloudCreate`. */
export function runHeadlessCloudCreate(
  args: HeadlessCloudHostArgs,
  tools: ReadonlyArray<{ name: string }> | undefined,
  sessionHost: HeadlessCloudSessionHost,
): Promise<void> {
  return startHeadlessCloudSession(args, tools, {
    entry: 'create',
    opener: () => openHeadlessCloudCreate(args),
    features: headlessCloudFeatures(args, sessionHost),
  }).done
}

/** gold `vVo` @202432597 — `runHeadlessCloudAttach`. */
export function runHeadlessCloudAttach(
  args: HeadlessCloudHostArgs,
  tools: ReadonlyArray<{ name: string }> | undefined,
  sessionId: string,
  sessionHost: HeadlessCloudSessionHost,
  { serveOnly = false }: { serveOnly?: boolean } = {},
): Promise<void> {
  if (serveOnly) {
    setAutoCompactWindowSurface(readAutoCompactWindowSurface(sessionHost))
  }
  return startHeadlessCloudSession(args, tools, {
    entry: 'attach',
    opener: () => openHeadlessCloudAttach(args, sessionId, serveOnly),
    features: serveOnly
      ? headlessCloudServeOnlyFeatures()
      : headlessCloudFeatures(args, sessionHost),
    ...(serveOnly && { attachHonours: ['attachServeRequest'] }),
  }).done
}

const CLOUD_BARE_NEEDS_PROMPT = 'Error: a cloud session needs a prompt'

/**
 * densable `wXn` @202426660 — `cloud_headless_bare` create.
 * `qt` staysAttached:!1; archive on dispose via existing `archiveRemoteSession`.
 */
export async function openHeadlessCloudBareCreate(
  args: HeadlessCloudHostArgs,
  prompt: string,
): Promise<HeadlessCloudOpenerResult> {
  if (!cloudBarePromptPresent(prompt)) {
    return { kind: 'failed', message: CLOUD_BARE_NEEDS_PROMPT }
  }
  const settingsCloud = await settingsToCloudEnabled().catch(() => false)
  const gate = headlessCloudModelGate(args, {
    settingsToCloudEnabled: settingsCloud,
    settings: getSettings_DEPRECATED() as CloudSettingsBag,
    hostFillsDefault: true,
  })
  if (gate.decision.action !== 'none') {
    logEvent('tengu_remote_model_gate_hint', {
      entry_point:
        'cloud_headless_bare' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      permission_mode: (gate.explicitMode ??
        'unset') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      action: gate.decision
        .action as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  }
  const currentBranch = (await getBranch()) || undefined
  logEvent('tengu_remote_create_session', {
    has_initial_prompt:
      'true' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    entry_point:
      'cloud_headless_bare' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    branch_mode: cloudBranchMode(
      args.poolOnBranch,
      args.poolRef,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  const promptUuid = randomUUID()
  const payload = headlessCloudBareTeleportPayload({
    prompt,
    promptUuid,
    currentBranch:
      (args.poolOnBranch ?? args.poolRef) == null ? currentBranch : undefined,
    poolOnBranch: args.poolOnBranch,
    poolRef: args.poolRef,
    title: args.sessionNameArg || undefined,
    permissionMode: gate.decision.permissionMode,
    model: gate.model,
  })
  const created = await teleportToRemote({
    initialMessage: payload.initialMessage,
    initialMessageUuid: payload.initialMessageUuid,
    signal: new AbortController().signal,
    source: payload.source,
    branchName: payload.branchName,
    title: payload.title,
    reuseOutcomeBranch: payload.reuseOutcomeBranch,
    explicitRef: payload.explicitRef,
    allowBundle: payload.allowBundle,
    staysAttached: payload.staysAttached,
    model: payload.model,
    permissionMode: payload.permissionMode,
  })
  if (!created) {
    return reportRemoteCreateSessionError({
      aborted: false,
      branchMode: cloudBranchMode(args.poolOnBranch, args.poolRef),
      entryPoint: 'cloud_headless_bare',
    })
  }
  logEvent('tengu_remote_create_session_success', {
    session_id:
      created.id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    entry_point:
      'cloud_headless_bare' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    branch_mode: cloudBranchMode(
      args.poolOnBranch,
      args.poolRef,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  return { kind: 'opened', sessionId: created.id, bound: false }
}

/**
 * densable `EXn` @202429218 — `cloud_headless_bare` attach.
 * Extra refuses vs Yo: `attach_wont_start` / `attach_busy`.
 */
export async function openHeadlessCloudBareAttach(
  sessionId: string,
): Promise<HeadlessCloudOpenerResult> {
  logEvent('tengu_remote_attach_session', {
    session_id:
      sessionId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    entry_point:
      'cloud_headless_bare' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  const view = cloudSessionViewUrl(sessionId)
  const labeled = formatCloudSessionId(sessionId)
  const w = await fetchSession(sessionId).then(
    E => ({
      archived: E.session_status === 'archived',
      awaitsAnswer: E.session_status === 'requires_action',
      busy: E.session_status === 'running',
      wontStart: E.startup_failure,
      boundDeviceUuid: E.bound_device_uuid,
    }),
    (E: unknown) => ({
      refused:
        E instanceof TeleportOperationError
          ? E.formattedMessage || E.message
          : errorMessage(E),
    }),
  )
  if ('refused' in w) {
    logRemoteHeadlessFeatureBad('attach_refused')
    return {
      kind: 'failed',
      message: `Error: ${(w.refused ?? '').slice(0, 300)}`,
    }
  }
  if (w.archived) {
    logEvent('tengu_remote_attach_session_rejected', {
      reason:
        'archived' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      entry_point:
        'cloud_headless_bare' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    logRemoteHeadlessFeatureBad('attach_archived')
    return { kind: 'failed', message: archivedCloudSessionMessage(sessionId) }
  }
  if (w.wontStart !== undefined) {
    logRemoteHeadlessFeatureBad('attach_wont_start')
    return {
      kind: 'failed',
      message: `Error: cloud session ${labeled} will not start: ${w.wontStart.slice(0, 200)} (${view})`,
    }
  }
  const turnBusy = (await cloudTurnInFlight(sessionId)) ?? w.busy
  if (turnBusy) {
    logRemoteHeadlessFeatureBad('attach_busy')
    return {
      kind: 'failed',
      message: `Error: cloud session ${labeled} is busy with a turn; wait for it to finish, or watch it at ${view}, then send the message again.`,
    }
  }
  if (w.awaitsAnswer) {
    logRemoteHeadlessFeatureBad('attach_requires_action')
    return {
      kind: 'failed',
      message: `Error: cloud session ${labeled} is waiting on a question; answer it where it was asked (${view}) before sending it another message.`,
    }
  }
  return { kind: 'opened', sessionId, bound: w.boundDeviceUuid !== undefined }
}

export function runHeadlessCloudBareCreate(
  args: HeadlessCloudHostArgs,
  tools: ReadonlyArray<{ name: string }> | undefined,
  prompt: string,
  sessionHost: HeadlessCloudSessionHost,
): Promise<void> {
  return startHeadlessCloudSession(args, tools, {
    entry: 'create',
    opener: () => openHeadlessCloudBareCreate(args, prompt),
    features: headlessCloudFeatures(args, sessionHost),
  }).done
}

export function runHeadlessCloudBareAttach(
  args: HeadlessCloudHostArgs,
  tools: ReadonlyArray<{ name: string }> | undefined,
  sessionId: string,
  sessionHost: HeadlessCloudSessionHost,
): Promise<void> {
  return startHeadlessCloudSession(args, tools, {
    entry: 'attach',
    opener: () => openHeadlessCloudBareAttach(sessionId),
    features: headlessCloudFeatures(args, sessionHost),
  }).done
}

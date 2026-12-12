import axios from 'axios'
import { realpath as fsRealpath } from 'fs/promises'
import { StructuredIO } from 'src/cli/structuredIO.js'
import { homedir } from 'os'
import { randomUUID } from 'crypto'
import { getOriginalCwd } from 'src/bootstrap/state.js'
import { getClaudeConfigHomeDir } from 'src/utils/envUtils.js'
import { findGitRoot } from 'src/utils/git.js'
import { errorMessage } from 'src/utils/errors.js'
import { logForDebugging, setHasFormattedOutput } from 'src/utils/debug.js'
import { getBootstrapSession } from 'src/utils/sessionRoot.js'
import { gracefulShutdown } from 'src/utils/gracefulShutdown.js'
import { sleep } from 'src/utils/sleep.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import type { PermissionMode } from '../../types/permissions.js'
import {
  hasSdkOauthRefresh,
  SDK_OAUTH_REFRESH_ENTRYPOINTS,
} from 'src/utils/residualFinalEnvGates.js'
import { setSdkOauthTokenRefreshCallback } from 'src/utils/sdkOauthTokenRefresh.js'
import {
  pollRemoteSessionEvents,
  interruptRemoteSession,
} from 'src/utils/teleport.js'
import {
  sendPayloadToRemoteSession,
  sendEventToRemoteSession,
} from 'src/utils/teleport/api.js'
import type { StdoutMessage } from 'src/entrypoints/sdk/controlTypes.js'
import { attachHeadlessFeatures } from '../headlessFeatureAttach.js'
import { createCloudHooksPack } from '../cloudHooksPack.js'
import { createCloudPluginsPack } from '../cloudPluginForward.js'
import { createCloudToolsPack } from '../cloudToolsPack.js'
import { createSettingsToCloudPack } from '../settingsToCloudPack.js'
import { composeExtraReachForCloudHooks } from '../extraReach.js'
import { mergeReachEnv, emptyReachMemory } from '../reachEnvBag.js'
import { legacyConfigFileCache } from '../legacyConfigFile.js'
import {
  cloudSessionViewUrl,
  logRemoteHeadlessFeatureBad,
} from './cliOptions.js'
import {
  replayCloudUserMessage,
  type HeadlessCloudHostArgs,
} from './consentAndDialogs.js'
import {
  type HeadlessCloudNotice,
  type HeadlessCloudNotApplied,
  describeCloudHostedControlRoute,
  CLOUD_HOSTED_NOT_SUPPORTED,
  classifyCloudInitializeOptions,
  HEADLESS_CLOUD_CREATE_HONOURS,
} from './controlRouting.js'
import {
  directorySyncEnvelope,
  waitDirSyncSeedAtExit,
} from './dirSyncAndBridge.js'
import {
  cloudSessionEnvelope,
  mergeOpenedCloudSessionNotices,
} from './attachBindingAndPolicy.js'
import {
  type HeadlessCloudHostResult,
  drainHeadlessCloudStdout,
  printHeadlessCloudNotice,
  enqueueControlError,
  enqueueControlSuccess,
  cloudInitializeSuccessEnvelope,
  extractUserContent,
  writeHeadlessCloudError,
  type HeadlessCloudOpenerResult,
  refuseHeadlessCloudLaunch,
  notAppliedReport,
} from './hostPolicyAndHelpers.js'
import {
  HeadlessCloudFrames,
  HeadlessCloudLiveness,
  HeadlessCloudOutbound,
  HeadlessCloudFeatureHandles,
  HEADLESS_CLOUD_QUEUE_CAP,
  HeadlessCloudHostRequests,
  type HeadlessCloudFeaturePack,
  HeadlessCloudAgentRequests,
} from './protocolQueues.js'

const POLL_BASE_INTERVAL_MS = 1000
const POLL_MAX_BACKOFF_MS = 30_000
const MAX_SEEN_EVENT_IDS = 4096

function extractHttpStatus(error: unknown): number | undefined {
  if (axios.isAxiosError(error)) {
    return error.response?.status
  }
  if (error !== null && typeof error === 'object') {
    const rec = error as { status?: unknown; response?: { status?: unknown } }
    if (typeof rec.status === 'number') return rec.status
    if (typeof rec.response?.status === 'number') return rec.response.status
  }
  return undefined
}

export function isPermanentPollError(error: unknown): boolean {
  const status = extractHttpStatus(error)
  if (status === 401 || status === 403 || status === 404) return true
  if (error instanceof Error) {
    if (error.name === 'UntrustedDeviceError') return true
    if (
      /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?\s*[:=]?\s*)(?:401|403|404)\b/i.test(
        error.message,
      )
    ) {
      return true
    }
  }
  return false
}

export async function hostHeadlessCloudSession(opts: {
  input: AsyncIterable<string>
  replayUserMessages?: boolean
  includePartialMessages?: boolean
  sessionId: string
  notices: HeadlessCloudNotice[]
  notApplied: HeadlessCloudNotApplied[]
  serveOnly: boolean
  entry: 'create' | 'attach'
  features?: HeadlessCloudFeatureHandles
  seedAbort?: AbortController
  pollEvents?: typeof pollRemoteSessionEvents
  openingRequests?: Array<{
    request: { subtype: 'set_permission_mode'; mode: PermissionMode }
    required: boolean
    describe: string
  }>
  sdkHost?: {
    frames: HeadlessCloudFrames | null
    liveness: HeadlessCloudLiveness | null
    outbound: HeadlessCloudOutbound | null
    features: HeadlessCloudFeatureHandles | null
    phase: 'pre_session' | 'live' | 'ending'
    connection: 'connecting' | 'live' | 'closed'
  }
}): Promise<HeadlessCloudHostResult> {
  const io = new StructuredIO(opts.input, opts.replayUserMessages)
  const outbound =
    opts.sdkHost?.outbound ??
    new HeadlessCloudOutbound(
      HEADLESS_CLOUD_QUEUE_CAP,
      Boolean(opts.replayUserMessages),
    )
  const features =
    opts.features ?? opts.sdkHost?.features ?? new HeadlessCloudFeatureHandles()
  // densable `tn.installOAuthBridge` @202380172 — hut() ∧ Wmt(io.requestOAuthTokenRefresh)
  if (
    hasSdkOauthRefresh() &&
    SDK_OAUTH_REFRESH_ENTRYPOINTS.has(process.env.CLAUDE_CODE_ENTRYPOINT ?? '')
  ) {
    setSdkOauthTokenRefreshCallback(() => io.requestOAuthTokenRefresh())
  }
  const drain = drainHeadlessCloudStdout(io)
  let lastEventId: string | null = null
  let stop = false
  const pollAbort = new AbortController()
  let pollSleepAbort: AbortController | null = null
  const seenEventIds = new Set<string>()
  let queuedSends = 0
  const frames = new HeadlessCloudFrames({
    entry: opts.entry,
    sessionId: opts.sessionId,
  })
  const liveness = new HeadlessCloudLiveness(
    {
      controlOnly: opts.serveOnly,
      queuedSendCount: () => queuedSends,
      reconnect: () => {
        // Wake the poll sleep immediately without resetting lastEventId so
        // previously delivered session history is not replayed as duplicates.
        pollSleepAbort?.abort()
      },
      line: (level, text) => {
        if (level === 'warning') {
          logForDebugging(`[headlessCloud] ${text}`, { level: 'warn' })
        } else {
          printHeadlessCloudNotice(text)
        }
      },
    },
    { titleFromFirstMessage: opts.entry === 'create' },
  )
  if (opts.sdkHost) {
    opts.sdkHost.frames = frames
    opts.sdkHost.liveness = liveness
    opts.sdkHost.outbound = outbound
    opts.sdkHost.features = features
    opts.sdkHost.phase = 'live'
    opts.sdkHost.connection = 'live'
  }
  let isResumeLoadPhase = opts.entry === 'attach'
  liveness.armStallWarning()
  if (opts.entry === 'attach') liveness.noteWorkerReady()

  const emitWorkerEvent = (event: StdoutMessage): void => {
    const bag = event as {
      type?: string
      subtype?: string
      uuid?: unknown
      id?: unknown
    }
    const dedupKey =
      typeof bag.uuid === 'string'
        ? bag.uuid
        : typeof bag.id === 'string'
          ? bag.id
          : undefined
    if (dedupKey !== undefined) {
      if (seenEventIds.has(dedupKey)) return
      if (seenEventIds.size >= MAX_SEEN_EVENT_IDS) {
        const oldest = seenEventIds.values().next().value
        if (oldest !== undefined) seenEventIds.delete(oldest)
      }
      seenEventIds.add(dedupKey)
    }
    const action = frames.handle(bag, 'worker')
    liveness.noteInbound(bag)
    if (action === 'drop' || action === 'hold') return
    const sanitized = frames.sanitize(
      event as unknown as Record<string, unknown>,
    ) as StdoutMessage
    if (action === 'init') {
      isResumeLoadPhase = false
      liveness.noteWorkerReady()
      features.noteWorkerInit(sanitized)
      features.noteWorkerLive()
      io.outbound.enqueue(sanitized)
      for (const held of frames.releaseHeld()) {
        io.outbound.enqueue(held as StdoutMessage)
      }
      return
    }
    isResumeLoadPhase = false
    if (frames.heldForInit.length > 0) {
      for (const held of frames.releaseHeld()) {
        io.outbound.enqueue(held as StdoutMessage)
      }
    }
    if (bag.type === 'result') {
      features.noteReply(sanitized)
      features.noteTurnEnded()
    }
    io.outbound.enqueue(sanitized)
  }

  let permanentPollError: string | null = null
  let resolvePermanentPollError!: (msg: string) => void
  const permanentPollErrorPromise = new Promise<string>(resolve => {
    resolvePermanentPollError = resolve
  })

  const pollLoop = (async () => {
    let consecutiveFailures = 0
    while (!stop && !pollAbort.signal.aborted) {
      let delayMs = POLL_BASE_INTERVAL_MS
      try {
        const page = await (opts.pollEvents ?? pollRemoteSessionEvents)(
          opts.sessionId,
          lastEventId,
          { skipMetadata: true },
        )
        consecutiveFailures = 0
        if (page.lastEventId) lastEventId = page.lastEventId
        for (const event of page.newEvents) {
          emitWorkerEvent(event as StdoutMessage)
        }
      } catch (error) {
        logForDebugging(`[headlessCloud] poll failed: ${errorMessage(error)}`)
        if (isPermanentPollError(error)) {
          const detail = errorMessage(error)
          logForDebugging(
            `[headlessCloud] stopping poll loop on permanent error: ${detail}`,
            { level: 'warn' },
          )
          permanentPollError = `Cloud session polling failed permanently: ${detail}`
          stop = true
          pollAbort.abort()
          resolvePermanentPollError(permanentPollError)
          void io.structuredInput.return(undefined).catch(() => undefined)
          break
        }
        consecutiveFailures += 1
        delayMs = Math.min(
          POLL_MAX_BACKOFF_MS,
          POLL_BASE_INTERVAL_MS * 2 ** Math.min(consecutiveFailures, 5),
        )
      }
      if (stop || pollAbort.signal.aborted) break
      const sleepAc = new AbortController()
      pollSleepAbort = sleepAc
      const onPollAbort = () => sleepAc.abort()
      pollAbort.signal.addEventListener('abort', onPollAbort, { once: true })
      try {
        await sleep(delayMs, sleepAc.signal)
      } finally {
        pollAbort.signal.removeEventListener('abort', onPollAbort)
        if (pollSleepAbort === sleepAc) pollSleepAbort = null
      }
    }
  })()

  try {
    for (const opening of opts.openingRequests ?? []) {
      const openingRes = await sendPayloadToRemoteSession(
        opts.sessionId,
        {
          type: 'control_request',
          request_id: `set-mode-${randomUUID()}`,
          request: opening.request,
        },
        '[headlessCloud openingPermissionMode]',
      )
      if (!openingRes.ok) {
        if (opening.required) {
          const message = `Error: failed to apply ${opening.describe}: ${openingRes.reason}`
          return { message, exitCode: 1 }
        }
        logForDebugging(
          `[headlessCloud] optional opening request (${opening.describe}) failed: ${openingRes.reason}`,
          { level: 'warn' },
        )
      }
    }
    const inputIter = io.structuredInput[Symbol.asyncIterator]()
    while (!stop && permanentPollError === null) {
      const nextInput = inputIter.next().then(
        r => ({ kind: 'input' as const, r }),
        () => ({
          kind: 'input' as const,
          r: { done: true as const, value: undefined },
        }),
      )
      const step = await Promise.race([
        nextInput,
        permanentPollErrorPromise.then(err => ({
          kind: 'poll_error' as const,
          err,
        })),
      ])
      if (step.kind === 'poll_error') {
        return { message: `Error: ${step.err}`, exitCode: 1 }
      }
      if (step.r.done) break
      const message = step.r.value
      if (message.type === 'control_request') {
        const msg = message as unknown as {
          request_id: string
          request: Record<string, unknown> & {
            subtype?: string
            mode?: string
            settings?: unknown
          }
        }
        const subtype = msg.request.subtype
        // densable `Feo`/`D` @191125901 — host-originated control on a cloud session.
        const { route } = describeCloudHostedControlRoute(msg.request, {
          strict: true,
        })
        const routed = new HeadlessCloudHostRequests().handleControlRequest(
          msg.request,
          { strict: true },
        )
        if (route.kind === 'reject' || routed === 'rejected') {
          enqueueControlError(
            io,
            msg.request_id,
            route.kind === 'reject' ? route.error : CLOUD_HOSTED_NOT_SUPPORTED,
          )
          continue
        }
        if (subtype === 'initialize') {
          const classified = classifyCloudInitializeOptions(
            msg.request,
            'strict',
          )
          if (classified.outcome === 'reject') {
            enqueueControlError(io, msg.request_id, classified.error)
            continue
          }
          enqueueControlSuccess(io, msg.request_id, {
            ...cloudInitializeSuccessEnvelope({}),
            ...(classified.ignored.includes('hooks') && {
              hooks_applied: false,
            }),
            ...(classified.ignored.includes('plugins') && {
              plugins_applied: false,
            }),
            cloudSession: cloudSessionEnvelope({
              sessionId: opts.sessionId,
              viewUrl: cloudSessionViewUrl(opts.sessionId),
              device: { status: 'unbound' },
              directorySync: directorySyncEnvelope({
                fileMode: 'unspecified',
              }),
            }),
            not_applied: opts.notApplied.map(({ kind, name }) => ({
              name,
              kind,
            })),
          })
          logEvent('tengu_remote_headless_client_host_request', {
            subtype:
              'initialize' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            outcome:
              'local' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            ignored_count: classified.ignored.length as never,
          })
          for (const notice of opts.notices) {
            printHeadlessCloudNotice(notice.text)
          }
          continue
        }
        if (subtype === 'interrupt') {
          liveness.noteInterrupt()
          try {
            await interruptRemoteSession(opts.sessionId)
            enqueueControlSuccess(io, msg.request_id)
          } catch (error) {
            enqueueControlError(
              io,
              msg.request_id,
              errorMessage(error) || 'Failed to interrupt remote session',
            )
          }
          continue
        }
        if (subtype === 'end_session') {
          enqueueControlSuccess(io, msg.request_id)
          stop = true
          pollAbort.abort()
          break
        }
        if (subtype === 'set_permission_mode' && opts.serveOnly) {
          enqueueControlError(
            io,
            msg.request_id,
            'serve-only attach does not apply permission mode',
          )
          continue
        }
        enqueueControlSuccess(io, msg.request_id)
        continue
      }
      const user = extractUserContent(message)
      if (user !== null && user.trim() !== '') {
        const queued = outbound.submit({
          kind: 'message',
          uuid:
            'uuid' in message && typeof message.uuid === 'string'
              ? message.uuid
              : undefined,
          content: user,
        })
        if (queued === 'redelivered') {
          if (opts.replayUserMessages) {
            const uuid =
              'uuid' in message && typeof message.uuid === 'string'
                ? message.uuid
                : randomUUID()
            io.outbound.enqueue(
              replayCloudUserMessage(
                opts.sessionId,
                uuid,
                user,
              ) as StdoutMessage,
            )
          }
          continue
        }
        if (queued === 'refused') {
          return {
            message:
              'Error: too many messages are waiting for the cloud session',
            exitCode: 1,
          }
        }
        queuedSends += 1
        features.noteTurnInFlight()
        liveness.noteDelivered(user)
        const wait = features.sendWait()
        if (wait) await wait()
        const sendUuid =
          'uuid' in message && typeof message.uuid === 'string'
            ? message.uuid
            : undefined
        const shiftedItem = outbound.shift()
        const sent = await sendEventToRemoteSession(
          opts.sessionId,
          user,
          sendUuid ? { uuid: sendUuid } : undefined,
        )
        if (sent.ok) {
          if (shiftedItem) outbound.confirmPosted(shiftedItem)
          queuedSends = Math.max(0, queuedSends - 1)
          features.noteMessageSent({ content: user })
          liveness.noteSendOk({ afterStop: true })
          if (opts.replayUserMessages) {
            const uuid = sendUuid ?? randomUUID()
            io.outbound.enqueue(
              replayCloudUserMessage(
                opts.sessionId,
                uuid,
                user,
              ) as StdoutMessage,
            )
          }
        }
        if (!sent.ok) {
          if (shiftedItem) {
            outbound.postsInFlight.delete(shiftedItem)
            outbound.failItem(shiftedItem, sent.reason, {
              posted: true,
              outcome: 'failed',
            })
          }
          queuedSends = Math.max(0, queuedSends - 1)
          return {
            message: `Error: failed to send message to cloud session ${opts.sessionId}: ${sent.reason}`,
            exitCode: 1,
          }
        }
      }
    }
    if (permanentPollError !== null) {
      return { message: `Error: ${permanentPollError}`, exitCode: 1 }
    }
  } finally {
    stop = true
    pollAbort.abort()
    io.outbound.done()
    // Official 2.1.336 (#171): skip sending goodbye/lease-release if the cloud
    // worker is still hydrating a very long history (`resume_load` phase).
    const { shouldSkipGoodbyeDuringResumeLoad } = await import(
      '../transports/ccrClient.js'
    )
    const skipGoodbye = shouldSkipGoodbyeDuringResumeLoad({
      isRemoteCloud: Boolean(process.env.CLAUDE_CODE_REMOTE),
      isResumeLoadPhase,
    })
    if (!skipGoodbye) {
      outbound.close('session_ended')
    }
    frames.close()
    await features.dispose()
    await liveness.stop()
    const seedNotice = await waitDirSyncSeedAtExit(
      opts.sessionId,
      opts.seedAbort ?? new AbortController(),
    )
    if (seedNotice) printHeadlessCloudNotice(seedNotice.text)
    await drain
    await pollLoop.catch(() => undefined)
  }
  return { exitCode: 0 }
}

/**
 * gold `In` @202416789 — refuse / notices / openSession host using local
 * print/SDK StructuredIO + existing CCR teleport/print-attach.
 */
export async function runHeadlessCloudHost(
  args: HeadlessCloudHostArgs,
  tools: ReadonlyArray<{ name: string }> | undefined,
  opts: {
    entry: 'create' | 'attach'
    opener: () => Promise<HeadlessCloudOpenerResult>
    features?: Array<Record<string, unknown>>
    attachHonours?: string[]
    sdkHost?: HeadlessCloudSdkHost
  },
): Promise<void> {
  const honours: readonly string[] =
    opts.entry === 'create'
      ? HEADLESS_CLOUD_CREATE_HONOURS
      : (opts.attachHonours ?? [])
  const refused = await refuseHeadlessCloudLaunch(args, tools, opts.entry)
  if (refused.kind === 'refused') {
    logRemoteHeadlessFeatureBad(refused.code)
    writeHeadlessCloudError(refused.message)
    await gracefulShutdown(1)
    return
  }
  refused.policy.notices.forEach(notice =>
    printHeadlessCloudNotice(notice.text),
  )
  const features = opts.sdkHost?.features ?? new HeadlessCloudFeatureHandles()
  // densable `F_e(!0),D3(!0)` @202417046 — formatted stream-json + remote surface.
  setHasFormattedOutput(true)
  getBootstrapSession().surfaceCapabilities.markRemote(true)
  const opened = await opts.opener()
  if (opened.kind === 'failed') {
    logRemoteHeadlessFeatureBad('open_threw')
    writeHeadlessCloudError(opened.message)
    await gracefulShutdown(1)
    return
  }
  const bound = opened.kind === 'opened' && opened.bound === true
  const withholdHostMcp = opened.mcpConsentRefusedUnsaved === true
  let result: HeadlessCloudHostResult
  try {
    const configHome = getClaudeConfigHomeDir()
    const realpathSafe = (p: string): Promise<string> =>
      fsRealpath(p).catch(() => p)
    const launchDir = getOriginalCwd()
    const projectDir = findGitRoot(launchDir) ?? launchDir
    await composeExtraReachForCloudHooks({
      kind: 'forward',
      launchDir,
      projectDir,
      configHome,
      extraReachRoots: [],
      realpath: realpathSafe,
    }).catch(() => undefined)
    void mergeReachEnv(emptyReachMemory(), {
      path: configHome,
      real: await realpathSafe(configHome),
    })
    void legacyConfigFileCache({}, { path: homedir() })
    const pluginPackNotices: HeadlessCloudNotice[] = []
    const packs = await attachHeadlessFeatures<HeadlessCloudFeaturePack>(
      [
        c =>
          createSettingsToCloudPack({
            forwardHomeSettings: args.forwardHomeSettings ?? true,
          })({
            bound,
            trigger: c.trigger,
            settingsToCloud: true,
          }),
        c =>
          createCloudHooksPack()({
            trigger: c.trigger,
            bound,
            sessionId: opened.sessionId,
          }),
        c =>
          createCloudPluginsPack()({
            trigger: c.trigger,
            bound,
            configHome,
            launchRoots: [launchDir, projectDir],
            realpath: realpathSafe,
            signal: opened.seedAbort?.signal,
            onNotice: notice => {
              pluginPackNotices.push({
                level: notice.level === 'warning' ? 'warning' : 'notice',
                text: notice.text,
              })
            },
          }),
        () =>
          createCloudToolsPack()({
            bound,
            ...(withholdHostMcp
              ? {
                  servedTools: undefined,
                  servedToolsUnavailable: 'device_mcp_refusal_unsaved',
                }
              : { servedTools: bound ? {} : undefined }),
          }),
      ],
      { trigger: opts.entry },
    )
    features.adopt(packs as HeadlessCloudFeaturePack[])
    const applied = notAppliedReport(
      refused.policy.notApplied,
      null,
      opts.entry,
      honours,
    )
    const openedWithNotices = mergeOpenedCloudSessionNotices(opened, applied)
    result = await hostHeadlessCloudSession({
      input: refused.input,
      replayUserMessages: args.effectiveReplayUserMessages,
      includePartialMessages: args.effectiveIncludePartialMessages,
      sessionId: openedWithNotices.sessionId,
      notices: [
        ...applied.notices,
        ...(openedWithNotices.notices ?? []),
        ...pluginPackNotices,
      ],
      notApplied: applied.entries,
      serveOnly: honours.includes('attachServeRequest'),
      entry: opts.entry,
      features,
      seedAbort: openedWithNotices.seedAbort,
      openingRequests: openedWithNotices.openingRequests,
      sdkHost: opts.sdkHost,
    })
  } finally {
    await features.dispose().catch(() => undefined)
    await Promise.resolve(opened.dispose?.()).catch(() => undefined)
  }
  if (result.message && result.exitCode === 0) {
    printHeadlessCloudNotice(result.message)
  } else if (result.message) {
    writeHeadlessCloudError(result.message)
  }
  await gracefulShutdown(result.exitCode)
}

/**
 * densable `m_n(e)` @202374511 — `{done: new tn(e).done}`.
 * densable `class tn` @202374555 wrapping existing CCR `runHeadlessCloudHost`.
 */
export class HeadlessCloudSdkHost {
  done: Promise<void>
  resolveDone: () => void = () => {}
  phase: 'pre_session' | 'live' | 'ending' = 'pre_session'
  oauthBridgeInstalled = false
  frames: HeadlessCloudFrames | null = null
  liveness: HeadlessCloudLiveness | null = null
  outbound: HeadlessCloudOutbound | null = null
  features: HeadlessCloudFeatureHandles | null = null
  agentRequests = new HeadlessCloudAgentRequests()
  hostRequests = new HeadlessCloudHostRequests()
  connection: 'connecting' | 'live' | 'closed' = 'connecting'
  /** densable `tn` ports.initializePolicy — gold In() pins `"strict"`. */
  initializePolicy: 'strict' | 'lenient' = 'strict'
  openingInitializeHonours: Set<string> = new Set()

  /** densable `tn.installOAuthBridge` @202380172 */
  installOAuthBridge(refresh: () => Promise<string | null>): void {
    if (
      hasSdkOauthRefresh() &&
      SDK_OAUTH_REFRESH_ENTRYPOINTS.has(
        process.env.CLAUDE_CODE_ENTRYPOINT ?? '',
      )
    ) {
      setSdkOauthTokenRefreshCallback(refresh)
      this.oauthBridgeInstalled = true
    }
  }

  constructor(
    args: HeadlessCloudHostArgs,
    tools: ReadonlyArray<{ name: string }> | undefined,
    opts: {
      entry: 'create' | 'attach'
      opener: () => Promise<HeadlessCloudOpenerResult>
      features?: Array<Record<string, unknown>>
      attachHonours?: string[]
    },
  ) {
    this.done = new Promise(resolve => {
      this.resolveDone = resolve
    })
    this.outbound = new HeadlessCloudOutbound(
      HEADLESS_CLOUD_QUEUE_CAP,
      Boolean(args.effectiveReplayUserMessages),
    )
    this.features = new HeadlessCloudFeatureHandles()
    this.features.adopt(
      (opts.features ?? []).map(pack => ({
        feature: typeof pack.kind === 'string' ? pack.kind : undefined,
        ...pack,
      })),
    )
    void runHeadlessCloudHost(args, tools, { ...opts, sdkHost: this }).finally(
      () => {
        this.phase = 'ending'
        this.connection = 'closed'
        this.resolveDone()
      },
    )
  }
}

export function startHeadlessCloudSession(
  args: HeadlessCloudHostArgs,
  tools: ReadonlyArray<{ name: string }> | undefined,
  opts: {
    entry: 'create' | 'attach'
    opener: () => Promise<HeadlessCloudOpenerResult>
    features?: Array<Record<string, unknown>>
    attachHonours?: string[]
  },
): { done: Promise<void> } {
  return { done: new HeadlessCloudSdkHost(args, tools, opts).done }
}

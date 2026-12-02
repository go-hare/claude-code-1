import { feature } from 'bun:bundle'
import { z } from 'zod/v4'
import { getMainThreadAgentId } from 'src/bootstrap/state.js'
import {
  formatRemoteControlSendBlock,
  getRemoteControlSendBlockReason,
} from 'src/bridge/remoteControlSendGate.js'
import {
  formatUnreachableElevatedRefusal,
  isRemoteControlPeerUnreachableFromHere,
} from 'src/bridge/trustedDevice.js'
import {
  buildTool,
  createDefaultCanUseTool,
  resolveToolUseContext,
  type Tool,
  type ToolCallContext,
  type ToolDef,
  type ToolDeps,
  type ToolUseContext,
} from 'src/Tool.js'
import { findTeammateTaskByAgentId } from 'src/tasks/InProcessTeammateTask/InProcessTeammateTask.js'
import {
  isLocalAgentTask,
  isObserverAgentTask,
  queuePendingMessage,
} from 'src/tasks/LocalAgentTask/LocalAgentTask.js'
import { findRunningWorkflowAgent } from 'src/tasks/LocalWorkflowTask/workflowAgentLookup.js'
import { isAgentStoppedByPerson } from 'src/utils/sessionHost.js'
import { isAutoModeActive } from 'src/utils/permissions/autoModeState.js'
import { isInProcessTeammateTask } from 'src/tasks/InProcessTeammateTask/types.js'
import { isMainSessionTask } from 'src/tasks/LocalMainSessionTask.js'
import { asAgentId, toAgentId } from 'src/types/ids.js'
import type { PermissionResult } from 'src/types/permissions.js'
import { getAgentContext } from 'src/utils/agentContext.js'
import { generateRequestId } from 'src/utils/agentId.js'
import { isAgentSwarmsEnabled } from 'src/utils/agentSwarmsEnabled.js'
import { isObserverTaskId } from 'src/utils/observerAgents.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { logForDebugging } from 'src/utils/debug.js'
import { readAgentMetadata } from 'src/utils/sessionPaths.js'
import { errorMessage } from 'src/utils/errors.js'
import {
  isDefinitelyOwnMessagingSocket,
  isOwnMessagingSocketTarget,
  isUdsMessageTooLargeError,
} from 'src/utils/udsMessaging.js'
import { truncate } from 'src/utils/format.js'
import { gracefulShutdown } from 'src/utils/gracefulShutdown.js'
import { lazySchema } from 'src/utils/lazySchema.js'
import { enqueuePendingNotification } from 'src/utils/messageQueueManager.js'
import {
  escapeAgentMessageBody,
  wrapAgentMessageEnvelope,
} from 'src/utils/crossSessionMessage.js'
import { parseAddress } from 'src/utils/peerAddress.js'
import { semanticBoolean } from 'src/utils/semanticBoolean.js'
import { jsonParse, jsonStringify } from 'src/utils/slowOperations.js'
import type { BackendType } from 'src/utils/swarm/backends/types.js'
import {
  MAIN_RECIPIENT_NAME,
  TEAM_LEAD_NAME,
} from 'src/utils/swarm/constants.js'
import { wakeIdleTeammate } from 'src/utils/swarm/inProcessRunner.js'
import {
  isShutdownFrameStale,
  readTeamFileAsync,
} from 'src/utils/swarm/teamHelpers.js'
import {
  getAgentId,
  getAgentName,
  getTeammateColor,
  getTeamName,
  isTeamLead,
  getDynamicTeamContext,
  isTeammate,
} from 'src/utils/teammate.js'
import {
  createShutdownApprovedMessage,
  createShutdownRejectedMessage,
  createShutdownRequestMessage,
  getActiveLeadVerifyKey,
  getInboxPath,
  getShownPlanDigest,
  hasPendingShutdownRequestForAddressee,
  hasTeamLeadEntryKeyForInbox,
  isStructuredProtocolMessage,
  recordPendingShutdownRequest,
  removePendingShutdownRequest,
  writeToMailbox,
} from 'src/utils/teammateMailbox.js'
import {
  formatResumedAgentMessage,
  resumeAgentBackground,
} from '../AgentTool/resumeAgent.js'
import { LIST_AGENTS_TOOL_NAME } from '../ListPeersTool/constants.js'
import {
  checkCrossMachineCredentialIsolation,
  CROSS_MACHINE_MESSAGING_UNAVAILABLE,
  isCrossMachineMessagingAvailable,
} from './cloudHop.js'
import { validateSendMessageTo } from './validateTo.js'
import {
  SEND_MESSAGE_PARAM_SET,
  SEND_MESSAGE_SUMMARY_MAX_CHARS,
  SEND_MESSAGE_TO_MAX_CHARS,
  SEND_MESSAGE_TO_MAX_RE,
  SEND_MESSAGE_TO_SINGLE_LINE_RE,
  SEND_MESSAGE_TOOL_NAME,
} from './constants.js'
import {
  buildPeerCandidates,
  classifySendMessagePin,
  formatAmbiguousMessage,
  findClosestPeerCandidates,
  listingRefMatchesCandidate,
  localClaimedRemoteBodies,
  normalizeAgentName,
  parseNameRef,
  resolvePeerByName,
  resolveTeammateByBareName,
  setSendMessagePinOnAppState,
  type PeerCandidate,
} from './nameResolve.js'
import {
  callerIsSubagentFromContext,
  classifyOwnNameTarget,
  describeOwnSession,
  formatImpersonationDisplay,
  formatImpersonationMessage,
  formatOwnNameAlsoNote,
  formatOwnNameNotSentDisplay,
  formatSelfSendMessage,
  isImpersonatingOwnSession,
  isOwnNameSearchComplete,
  shouldTreatPrefixAmbiguousAsSelfSend,
  shouldTreatNotFoundAsSelfSend,
  SELF_SEND_ERROR_CLASS,
} from './ownSession.js'
import { DESCRIPTION, getPrompt } from './prompt.js'
import { renderToolResultMessage, renderToolUseMessage } from './UI.js'

/** densable D6 — reserved recipient routed to the main conversation queue. */
export const MAIN_RECIPIENT = MAIN_RECIPIENT_NAME

export type SendDeliveryScope = 'local' | 'cross-host'
export type SendDeliveryRoute =
  | 'mailbox'
  | 'local-agent'
  | 'uds'
  | 'bridge'
  | 'tcp'
  | 'peer-discovery'

export type StructuredDeliveryFailure = {
  scope: SendDeliveryScope
  route: SendDeliveryRoute
  target: string
  errorClass: string
  detail: string
}

/**
 * E-L2: Structured delivery failure logging distinguishing local vs cross-host
 * routing failures across mailbox, local-agent, UDS, bridge, TCP, and peer discovery.
 */
export function logStructuredDeliveryFailure(
  failure: StructuredDeliveryFailure,
): void {
  logForDebugging(
    `[SendMessageTool] delivery_failure scope=${failure.scope} route=${failure.route} target=${failure.target} errorClass=${failure.errorClass} detail=${failure.detail}`,
  )
}

export const PEER_MESSAGING_POLICY_DENIED_MESSAGE =
  'Peer messaging is disabled by your organization policy (allow_mycelium). Nothing was sent.'

export const ISOLATE_PEER_MACHINES_CONSENT_REQUIRED_MESSAGE =
  'Cross-machine messaging is restricted by isolatePeerMachines and requires explicit user approval before sending to a peer session on another machine.'

export const CROSS_MACHINE_BRIDGE_CONSENT_REQUIRED_MESSAGE =
  'Sending to a Remote Control peer session on another machine requires explicit user approval. Re-send so the permission prompt can confirm the target session.'

/** Internal pin stamped ONLY by checkPermissions on updatedInput for approved cross-machine targets. */
export const BRIDGE_CONSENT_PIN_KEY = '__sendMessageBridgeConsentPin'

export type BridgeConsentPin = {
  bridgeSessionId: string
  isolated: boolean
}

/**
 * E-H4: Enforce organization policy limit `allow_mycelium` (HIPAA/ZDR peer messaging control).
 * Fails closed on unexpected lookup errors.
 */
export function isPeerMessagingAllowedByPolicy(): boolean {
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { isPolicyAllowed } =
      require('src/services/policyLimits/index.js') as typeof import('src/services/policyLimits/index.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    return isPolicyAllowed('allow_mycelium')
  } catch (err) {
    logStructuredDeliveryFailure({
      scope: 'cross-host',
      route: 'peer-discovery',
      target: '*',
      errorClass: 'policy_lookup_failed',
      detail: errorMessage(err),
    })
    return false
  }
}

function refuseIfPeerMessagingPolicyDenied(
  scope: SendDeliveryScope,
  route: SendDeliveryRoute,
  target: string,
  detail: string,
): {
  data: { success: false; message: string; errorClass: 'policy_denied' }
} | null {
  if (isPeerMessagingAllowedByPolicy()) return null
  logStructuredDeliveryFailure({
    scope,
    route,
    target,
    errorClass: 'policy_denied',
    detail,
  })
  return {
    data: {
      success: false,
      message: PEER_MESSAGING_POLICY_DENIED_MESSAGE,
      errorClass: 'policy_denied',
    },
  }
}

/**
 * E-H4: Read restrictive `isolatePeerMachines` setting from merged settings.
 * When enabled, cross-machine peer discovery is isolated unless explicitly approved
 * and cross-machine permission prompts carry the unwaivable `isolatePeerMachines`
 * circuit breaker.
 */
export function isIsolatePeerMachinesEnabled(): boolean {
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { getFlagSettingsInline } =
      require('src/bootstrap/state/settingsAndExtensions.js') as typeof import('src/bootstrap/state/settingsAndExtensions.js')
    const { getInitialSettings, getSettings_DEPRECATED } =
      require('src/utils/settings/settings.js') as typeof import('src/utils/settings/settings.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    if (getFlagSettingsInline()?.isolatePeerMachines === true) return true
    if (getInitialSettings()?.isolatePeerMachines === true) return true
    if (getSettings_DEPRECATED()?.isolatePeerMachines === true) return true
    return false
  } catch (err) {
    logForDebugging(
      `[SendMessageTool] isolatePeerMachines lookup failed: ${errorMessage(err)}`,
    )
    return false
  }
}

export function getBridgeConsentPin(
  input: unknown,
): BridgeConsentPin | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const raw = (input as Record<string, unknown>)[BRIDGE_CONSENT_PIN_KEY]
  if (typeof raw !== 'object' || raw === null) return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.bridgeSessionId !== 'string' || !rec.bridgeSessionId) {
    return undefined
  }
  return {
    bridgeSessionId: rec.bridgeSessionId,
    isolated: rec.isolated === true,
  }
}

export function hasBridgeConsentForTarget(
  input: unknown,
  targetBridgeSessionId: string,
): boolean {
  const pin = getBridgeConsentPin(input)
  return pin !== undefined && pin.bridgeSessionId === targetBridgeSessionId
}

export function buildCrossMachineBridgeAsk(
  input: Input,
  targetDisplay: string,
  resolvedBridgeId: string,
): Extract<PermissionResult, { behavior: 'ask' }> {
  const isolated = isIsolatePeerMachinesEnabled()
  return {
    behavior: 'ask' as const,
    message: isolated
      ? `Send a message to Remote Control session ${targetDisplay}? isolatePeerMachines is enabled: explicit user approval is required before reaching a peer session on another machine via Anthropic's servers.`
      : `Send a message to Remote Control session ${targetDisplay}? It arrives as a user prompt on the receiving Claude (possibly another machine) via Anthropic's servers.`,
    updatedInput: {
      ...input,
      [BRIDGE_CONSENT_PIN_KEY]: {
        bridgeSessionId: resolvedBridgeId,
        isolated,
      },
    } as unknown as Record<string, unknown>,
    suppressAlwaysAllowRule: true,
    decisionReason: {
      type: 'safetyCheck' as const,
      reason: isolated
        ? 'Cross-machine bridge message requires explicit user approval (isolatePeerMachines)'
        : 'Cross-machine bridge message requires explicit user consent',
      classifierApprovable: false,
      ...(isolated ? { circuitBreaker: 'isolatePeerMachines' as const } : {}),
    },
  }
}

export function buildCrossMachineTcpAsk(
  input: Input,
  targetDisplay: string,
): Extract<PermissionResult, { behavior: 'ask' }> {
  const isolated = isIsolatePeerMachinesEnabled()
  const addr = parseAddress(input.to)
  return {
    behavior: 'ask' as const,
    message: isolated
      ? `Send a message to LAN peer ${targetDisplay}? isolatePeerMachines is enabled: explicit user approval is required before connecting over TCP to another machine.`
      : `Send a message to LAN peer ${targetDisplay}? This connects directly over TCP to a machine on your local network.`,
    updatedInput: {
      ...input,
      [BRIDGE_CONSENT_PIN_KEY]: {
        bridgeSessionId: `tcp:${addr.target}`,
        isolated,
      },
    } as unknown as Record<string, unknown>,
    suppressAlwaysAllowRule: true,
    decisionReason: {
      type: 'safetyCheck' as const,
      reason: isolated
        ? 'Cross-machine LAN message requires explicit user approval (isolatePeerMachines)'
        : 'Cross-machine LAN message requires explicit user consent',
      classifierApprovable: false,
      ...(isolated ? { circuitBreaker: 'isolatePeerMachines' as const } : {}),
    },
  }
}

export type PeerDiscoverySources = {
  listUdsPeers: () => Promise<
    Array<{
      name?: string
      cwd?: string
      messagingSocketPath?: string
      bridgeSessionId?: string | null
      kind?: string
    }>
  >
  listBridgePeers: () => Promise<
    Array<{ address: string; name?: string; cwd?: string }>
  >
  listAccountBridgePeers: (status: {
    failed: boolean
    truncated: boolean
  }) => Promise<
    Array<{
      id: string
      title: string | null
      environmentKind?: string
    }>
  >
  listCloudPeers: () => Promise<{
    sessions: Array<{ id: string }>
    truncated?: boolean
  }>
  listAllLiveSessions: () => Promise<Array<{ bridgeSessionId?: string | null }>>
}

export type PeerDiscoveryOutcome =
  | {
      blocked: true
      reason: 'allow_mycelium_denied'
      message: string
    }
  | {
      blocked: false
      isolatedRemotePeers: boolean
      udsPeers: Awaited<ReturnType<PeerDiscoverySources['listUdsPeers']>>
      bridgeList: Awaited<ReturnType<PeerDiscoverySources['listBridgePeers']>>
      accountBridge: Awaited<
        ReturnType<PeerDiscoverySources['listAccountBridgePeers']>
      >
      cloudList: Awaited<ReturnType<PeerDiscoverySources['listCloudPeers']>>
      allLive: Awaited<ReturnType<PeerDiscoverySources['listAllLiveSessions']>>
      accountStatus: { failed: boolean; truncated: boolean }
    }

/**
 * E-H4: Shared peer-discovery gate enforcing `allow_mycelium` and `isolatePeerMachines`.
 * - When `allow_mycelium` is denied, blocks ALL peer discovery (local UDS + remote bridge/cloud).
 * - When `isolatePeerMachines` is enabled and `includeRemoteBridgePeers` is false,
 *   isolates remote bridge/account/cloud peer discovery while keeping same-machine UDS peers.
 */
export async function discoverPeersForSend(opts: {
  includeRemoteBridgePeers: boolean
  sources: PeerDiscoverySources
  targetForLog?: string
}): Promise<PeerDiscoveryOutcome> {
  if (!isPeerMessagingAllowedByPolicy()) {
    logStructuredDeliveryFailure({
      scope: 'cross-host',
      route: 'peer-discovery',
      target: opts.targetForLog ?? '*',
      errorClass: 'policy_denied',
      detail: 'allow_mycelium policy denied peer discovery',
    })
    return {
      blocked: true,
      reason: 'allow_mycelium_denied',
      message: PEER_MESSAGING_POLICY_DENIED_MESSAGE,
    }
  }
  const isolatedRemotePeers =
    isIsolatePeerMachinesEnabled() && !opts.includeRemoteBridgePeers
  const accountStatus = { failed: false, truncated: false }
  const target = opts.targetForLog ?? '*'

  const safeLocalUds = opts.sources.listUdsPeers().catch(err => {
    logStructuredDeliveryFailure({
      scope: 'local',
      route: 'peer-discovery',
      target,
      errorClass: 'local_uds_discovery_failed',
      detail: errorMessage(err),
    })
    return [] as Awaited<ReturnType<PeerDiscoverySources['listUdsPeers']>>
  })
  const safeAllLive = opts.sources.listAllLiveSessions().catch(err => {
    logStructuredDeliveryFailure({
      scope: 'local',
      route: 'peer-discovery',
      target,
      errorClass: 'local_live_sessions_failed',
      detail: errorMessage(err),
    })
    return [] as Awaited<
      ReturnType<PeerDiscoverySources['listAllLiveSessions']>
    >
  })
  const safeBridge = isolatedRemotePeers
    ? Promise.resolve(
        [] as Awaited<ReturnType<PeerDiscoverySources['listBridgePeers']>>,
      )
    : opts.sources.listBridgePeers().catch(err => {
        logStructuredDeliveryFailure({
          scope: 'cross-host',
          route: 'peer-discovery',
          target,
          errorClass: 'cross_host_bridge_discovery_failed',
          detail: errorMessage(err),
        })
        return [] as Awaited<
          ReturnType<PeerDiscoverySources['listBridgePeers']>
        >
      })
  const safeAccountBridge = isolatedRemotePeers
    ? Promise.resolve(
        [] as Awaited<
          ReturnType<PeerDiscoverySources['listAccountBridgePeers']>
        >,
      )
    : opts.sources.listAccountBridgePeers(accountStatus).catch(err => {
        accountStatus.failed = true
        logStructuredDeliveryFailure({
          scope: 'cross-host',
          route: 'peer-discovery',
          target,
          errorClass: 'cross_host_account_bridge_discovery_failed',
          detail: errorMessage(err),
        })
        return [] as Awaited<
          ReturnType<PeerDiscoverySources['listAccountBridgePeers']>
        >
      })
  const safeCloud = isolatedRemotePeers
    ? Promise.resolve({
        sessions: [] as Array<{ id: string }>,
        truncated: false,
      })
    : opts.sources.listCloudPeers().catch(err => {
        logStructuredDeliveryFailure({
          scope: 'cross-host',
          route: 'peer-discovery',
          target,
          errorClass: 'cross_host_cloud_discovery_failed',
          detail: errorMessage(err),
        })
        return { sessions: [] as Array<{ id: string }>, truncated: false }
      })

  const [udsPeers, bridgeList, accountBridge, cloudList, allLive] =
    await Promise.all([
      safeLocalUds,
      safeBridge,
      safeAccountBridge,
      safeCloud,
      safeAllLive,
    ])

  return {
    blocked: false,
    isolatedRemotePeers,
    udsPeers,
    bridgeList,
    accountBridge,
    cloudList,
    allLive,
    accountStatus,
  }
}

/**
 * E-H4: Evaluate peer send permissions for explicit `bridge:` / `uds:` / `tcp:`
 * addresses AND bare-name (`scheme === 'other'`) targets that resolve to a
 * cross-machine `bridge-session`, enforcing `allow_mycelium` and `isolatePeerMachines`.
 */
export async function evaluatePeerSendPermissions(
  input: Input,
  deps: Pick<ToolDeps, 'getAppState'> & { tasks?: ToolDeps['tasks'] },
  opts?: {
    lanPipesEnabled?: boolean
    peerSources?: PeerDiscoverySources
  },
): Promise<PermissionResult | null> {
  const addr = parseAddress(input.to)

  if (
    addr.scheme === 'bridge' ||
    addr.scheme === 'uds' ||
    addr.scheme === 'tcp'
  ) {
    if (!isPeerMessagingAllowedByPolicy()) {
      return {
        behavior: 'deny' as const,
        message: PEER_MESSAGING_POLICY_DENIED_MESSAGE,
        decisionReason: {
          type: 'safetyCheck' as const,
          reason:
            'Peer messaging is disabled by organization policy (allow_mycelium)',
          classifierApprovable: false,
        },
      }
    }
  }

  if (addr.scheme === 'bridge') {
    // densable: via==="remote-control" && H9b() → deny P9b (cloud → elevated RC).
    if (isRemoteControlPeerUnreachableFromHere()) {
      return {
        behavior: 'deny' as const,
        message: formatUnreachableElevatedRefusal(input.to),
        decisionReason: {
          type: 'other' as const,
          reason:
            'target is an elevated-security session unreachable from a cloud session',
        },
      }
    }
    return buildCrossMachineBridgeAsk(input, input.to, addr.target)
  }

  if (opts?.lanPipesEnabled && addr.scheme === 'tcp') {
    return buildCrossMachineTcpAsk(input, input.to)
  }

  // Bare-name / `name [ref]` resolution check: ensure a bare name resolving to
  // a cross-machine `bridge-session` NEVER bypasses the cross-machine consent gate.
  if (
    addr.scheme === 'other' &&
    typeof input.message === 'string' &&
    input.message.trim().length > 0 &&
    input.to !== '*' &&
    input.to !== MAIN_RECIPIENT
  ) {
    const appStateNow = deps.getAppState?.() as
      | Partial<ReturnType<ToolDeps['getAppState']>>
      | undefined
    const tasks = appStateNow?.tasks ?? deps.tasks?.() ?? {}
    const registry = appStateNow?.agentNameRegistry
    // Local in-process subagent wins over peer resolution (bare name always wins).
    const maybeAgentId =
      registry?.get(input.to) ?? (input.to in tasks ? input.to : undefined)
    if (maybeAgentId !== undefined && isLocalAgentTask(tasks[maybeAgentId])) {
      return null
    }
    // Active same-session teammate wins over peer resolution.
    const teamName = getTeamName(appStateNow?.teamContext)
    const teamFile = teamName
      ? await readTeamFileAsync(teamName).catch(() => null)
      : null
    const bareTeammate = resolveTeammateByBareName({
      to: input.to,
      teamName,
      teamContextTeammates: appStateNow?.teamContext?.teammates,
      teamFileMembers: teamFile?.members,
      teamLeadName: TEAM_LEAD_NAME,
    })
    if (bareTeammate !== null) {
      return null
    }

    const pins = appStateNow?.sendMessagePins ?? {}
    const parsedRef = parseNameRef(input.to)
    const pinKey = normalizeAgentName(parsedRef?.name ?? input.to)
    const existingPin = Object.hasOwn(pins, pinKey) ? pins[pinKey] : undefined
    const existingPinKind = classifySendMessagePin(existingPin)

    if (!isPeerMessagingAllowedByPolicy()) {
      // If pinned to a peer session, fail closed directly in checkPermissions.
      if (existingPin !== undefined) {
        return {
          behavior: 'deny' as const,
          message: PEER_MESSAGING_POLICY_DENIED_MESSAGE,
          decisionReason: {
            type: 'safetyCheck' as const,
            reason:
              'Peer messaging is disabled by organization policy (allow_mycelium)',
            classifierApprovable: false,
          },
        }
      }
      return null
    }

    let sources = opts?.peerSources
    if (!sources) {
      /* eslint-disable @typescript-eslint/no-require-imports */
      const udsClient =
        require('src/utils/udsClient.js') as typeof import('src/utils/udsClient.js')
      const bridgePeers =
        require('src/bridge/peerSessions.js') as typeof import('src/bridge/peerSessions.js')
      const cloudPeers =
        require('src/utils/teleport/cloudPeerSessions.js') as typeof import('src/utils/teleport/cloudPeerSessions.js')
      /* eslint-enable @typescript-eslint/no-require-imports */
      sources = {
        listUdsPeers: () => udsClient.listPeers(),
        listBridgePeers: () => bridgePeers.listBridgePeers(),
        listAccountBridgePeers: status =>
          bridgePeers.listBridgePeerSessions(status),
        listCloudPeers: () => cloudPeers.listCloudPeerSessions(),
        listAllLiveSessions: () => udsClient.listAllLiveSessions(),
      }
    }

    // During checkPermissions, inspect remote bridge candidates even when
    // isolatePeerMachines is enabled so we can surface the unwaivable
    // isolatePeerMachines consent prompt rather than letting bare names slip past.
    const discovery = await discoverPeersForSend({
      includeRemoteBridgePeers: true,
      sources,
      targetForLog: input.to,
    })
    if (discovery.blocked) {
      return {
        behavior: 'deny' as const,
        message: discovery.message,
        decisionReason: {
          type: 'safetyCheck' as const,
          reason:
            'Peer messaging is disabled by organization policy (allow_mycelium)',
          classifierApprovable: false,
        },
      }
    }

    const candidates = buildPeerCandidates({
      udsPeers: discovery.udsPeers,
      bridgePeers: discovery.bridgeList,
      accountBridgePeers: discovery.accountBridge,
    })
    const resolved = resolvePeerByName({
      to: input.to,
      pins,
      candidates,
      localClaimed: localClaimedRemoteBodies(discovery.allLive),
    })

    if (
      resolved.kind === 'ok' &&
      resolved.candidate.kind === 'bridge-session'
    ) {
      const cand = resolved.candidate
      if (isRemoteControlPeerUnreachableFromHere()) {
        return {
          behavior: 'deny' as const,
          message: formatUnreachableElevatedRefusal(cand.name),
          decisionReason: {
            type: 'other' as const,
            reason:
              'target is an elevated-security session unreachable from a cloud session',
          },
        }
      }
      return buildCrossMachineBridgeAsk(
        input,
        `${cand.name} (${cand.address})`,
        cand.id,
      )
    }

    // If a pin explicitly targets a remote-control/cloud session that did not
    // resolve locally (e.g. transient discovery lag), still gate with bridge ask.
    if (
      resolved.kind === 'not-found' &&
      existingPin !== undefined &&
      (existingPinKind === 'remote-control' || existingPinKind === 'cloud')
    ) {
      return buildCrossMachineBridgeAsk(
        input,
        `${existingPin.name} (bridge:${existingPin.id})`,
        existingPin.id,
      )
    }
  }

  return null
}

type BridgePeerDropOutcome =
  | 'duplicate'
  | 'rate-limited'
  | 'queue-full'
  | 'hop-loop'
  | 'hop-runaway'

/**
 * Official 2.1.323 #2164 (`eFr`): resolve the inbound peer hopChain to forward
 * on a cross-session send. When forwarding to a same-machine local peer from a
 * verified local peer origin, skip hop-budget propagation if
 * `shouldSkipLocalHopCount({ verifiedLocal })` is true.
 */
function resolveForwardedPeerHopChain(
  messages: ToolUseContext['messages'],
  targetIsLocalPeer: boolean,
): readonly string[] | undefined {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { extractInboundPeerHopChain } =
    require('src/utils/peerAdmission.js') as typeof import('src/utils/peerAdmission.js')
  const { shouldSkipLocalHopCount } =
    require('src/utils/udsOutboundPacer.js') as typeof import('src/utils/udsOutboundPacer.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  const inboundHopChain = extractInboundPeerHopChain(messages)
  if (inboundHopChain === undefined) return undefined
  if (targetIsLocalPeer) {
    let verifiedLocal = false
    if (messages) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i] as
          | {
              type?: string
              toolUseResult?: unknown
              isCompactSummary?: boolean
              origin?: {
                kind?: string
                verifiedLocal?: boolean
                verifiedPeerPid?: number
                from?: string
              }
            }
          | undefined
        if (
          !msg ||
          msg.type !== 'user' ||
          msg.toolUseResult ||
          msg.isCompactSummary
        ) {
          continue
        }
        if (msg.origin?.kind === 'peer') {
          verifiedLocal =
            msg.origin.verifiedLocal === true ||
            msg.origin.verifiedPeerPid !== undefined ||
            (typeof msg.origin.from === 'string' &&
              msg.origin.from.startsWith('uds:'))
        }
        break
      }
    }
    if (shouldSkipLocalHopCount({ verifiedLocal })) {
      return undefined
    }
  }
  return inboundHopChain
}

/**
 * Official 2.1.323 #2101: classify a peer drop error (outbound pacer or
 * bridge admission rejection) and notify the active REPL bridge handle via
 * `reportPeerMessageDropped` so Desktop does not stay stuck busy.
 */
function classifyPeerDropOutcome(
  err: unknown,
): BridgePeerDropOutcome | undefined {
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { isUdsOutboundPacedError } =
      require('src/utils/udsOutboundPacer.js') as typeof import('src/utils/udsOutboundPacer.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    if (isUdsOutboundPacedError(err)) {
      return 'rate-limited'
    }
  } catch (pacerErr) {
    logForDebugging(
      `[SendMessageTool] outbound pacer classification helper unavailable: ${errorMessage(pacerErr)}`,
    )
  }
  const msg = typeof err === 'string' ? err : errorMessage(err)
  const lower = msg.toLowerCase()
  if (lower.includes('hop-loop')) return 'hop-loop'
  if (lower.includes('hop-runaway')) return 'hop-runaway'
  if (lower.includes('queue-full') || lower.includes('queue full')) {
    return 'queue-full'
  }
  if (
    lower.includes('rate-limited') ||
    lower.includes('rate limit') ||
    lower.includes('http 429')
  ) {
    return 'rate-limited'
  }
  if (lower.includes('duplicate')) return 'duplicate'
  return undefined
}

function notifyBridgePeerMessageDropped(
  from: string,
  err: unknown,
  lane: 'bridge' | 'socket',
): void {
  const outcome = classifyPeerDropOutcome(err)
  if (!outcome) return
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { getReplBridgeHandle } =
      require('src/bridge/replBridgeHandle.js') as typeof import('src/bridge/replBridgeHandle.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    getReplBridgeHandle()?.reportPeerMessageDropped?.({
      from,
      outcome,
      lane,
    })
  } catch (notifyErr) {
    logStructuredDeliveryFailure({
      scope: lane === 'bridge' ? 'cross-host' : 'local',
      route: lane === 'bridge' ? 'bridge' : 'uds',
      target: from,
      errorClass: 'drop_notify_failed',
      detail: errorMessage(notifyErr),
    })
  }
}

/** densable g5 leftover — ALS + optional agentId, not ToolUseContext fields. */
function callerIsSubagentForSend(context?: { agentId?: string }): boolean {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { getTeammateContext } =
    require('src/utils/teammateContext.js') as typeof import('src/utils/teammateContext.js')
  const { getAgentContext } =
    require('src/utils/agentContext.js') as typeof import('src/utils/agentContext.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  return callerIsSubagentFromContext({
    teammateContext: getTeammateContext(),
    agentContext:
      getAgentContext() ??
      (context?.agentId ? { agentType: 'subagent' } : undefined),
  })
}

/** densable DEe(to, g5(t)) — name from QV via DHm. */
function formatDeeMessage(to: string, context?: { agentId?: string }): string {
  const callerIsSubagent = callerIsSubagentForSend(context)
  const self = describeOwnSession(callerIsSubagent)
  return formatSelfSendMessage(to, self?.name ?? null, callerIsSubagent)
}

/** leftover Qen/Zen/Jen on not-found. Local: no mailbox fake-send. */
function buildOwnNameMissOutcome(
  to: string,
  message: unknown,
  opts: {
    closest: PeerCandidate[]
    searchTruncated?: boolean
    pinnedIdentityClaimedLocally?: string
  },
  context?: { agentId?: string },
):
  | {
      kind: 'dee'
      data: {
        success: false
        message: string
        display: string
        errorClass: typeof SELF_SEND_ERROR_CLASS
      }
    }
  | {
      kind: 'not-found'
      data: {
        success: false
        message: string
        display: string
        errorClass: 'not_reachable'
      }
    } {
  const qen = typeof message === 'string' ? classifyOwnNameTarget(to) : 'no'
  const zen = isOwnNameSearchComplete({
    searchTruncated: opts.searchTruncated,
    pinnedIdentityClaimedLocally: opts.pinnedIdentityClaimedLocally,
  })
  if (shouldTreatNotFoundAsSelfSend(qen, to, opts.closest, zen)) {
    return {
      kind: 'dee',
      data: {
        success: false,
        message: formatDeeMessage(to, context),
        display: formatOwnNameNotSentDisplay(to),
        errorClass: SELF_SEND_ERROR_CLASS,
      },
    }
  }
  const didYouMean =
    opts.closest.length > 0
      ? ` Did you mean: ${opts.closest.map(c => c.name).join(', ')}?`
      : ''
  const jen =
    qen !== 'no'
      ? formatOwnNameAlsoNote(to, callerIsSubagentForSend(context))
      : ''
  let body = `No agent named '${to}' is reachable.${didYouMean}${jen}\nUse ListAgents to discover targets (name [ref]).`
  let display = `Not sent — no agent named '${to}' is reachable.${didYouMean}`
  if (opts.searchTruncated) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { appendSearchTruncatedBody, searchTruncatedDisplayNote } =
      require('src/utils/sessionListIncompleteCopy.js') as typeof import('src/utils/sessionListIncompleteCopy.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    body = appendSearchTruncatedBody(body, true)
    display += searchTruncatedDisplayNote(true)
  }
  return {
    kind: 'not-found',
    data: {
      success: false,
      message: body,
      display,
      errorClass: 'not_reachable',
    },
  }
}

/** leftover Qen/Zen on yRw prefix-ambiguous. Official DEe only when matchedBy prefix. */
function buildOwnNameAmbiguousOutcome(
  to: string,
  message: unknown,
  opts: {
    matchedBy: 'exact' | 'prefix'
    searchTruncated?: boolean
    pinnedIdentityClaimedLocally?: string
  },
  context?: { agentId?: string },
):
  | {
      kind: 'dee'
      data: {
        success: false
        message: string
        display: string
        errorClass: typeof SELF_SEND_ERROR_CLASS
      }
    }
  | { kind: 'ambiguous' } {
  const qen = typeof message === 'string' ? classifyOwnNameTarget(to) : 'no'
  const zen = isOwnNameSearchComplete({
    searchTruncated: opts.searchTruncated,
    pinnedIdentityClaimedLocally: opts.pinnedIdentityClaimedLocally,
  })
  if (shouldTreatPrefixAmbiguousAsSelfSend(qen, opts.matchedBy, zen)) {
    return {
      kind: 'dee',
      data: {
        success: false,
        message: formatDeeMessage(to, context),
        display: formatOwnNameNotSentDisplay(to),
        errorClass: SELF_SEND_ERROR_CLASS,
      },
    }
  }
  return { kind: 'ambiguous' }
}

/** densable Xen → Jio → VEt. */
function refuseOwnOrImpersonatedSocket(
  to: string,
  sock: string,
  context?: { agentId?: string },
):
  | { kind: 'self'; message: string; display: string }
  | {
      kind: 'impersonation'
      message: string
      display: string
      degradedClass: 'claimed_locally'
    }
  | undefined {
  if (isDefinitelyOwnMessagingSocket(sock)) {
    return {
      kind: 'self',
      message: formatDeeMessage(to, context),
      display: formatOwnNameNotSentDisplay(to),
    }
  }
  if (isImpersonatingOwnSession(to, sock)) {
    return {
      kind: 'impersonation',
      message: formatImpersonationMessage(to),
      display: formatImpersonationDisplay(to),
      degradedClass: 'claimed_locally',
    }
  }
  if (isOwnMessagingSocketTarget(sock)) {
    return {
      kind: 'self',
      message: formatDeeMessage(to, context),
      display: formatOwnNameNotSentDisplay(to),
    }
  }
  return undefined
}

/**
 * densable `na` / `So` — character truncate with high-surrogate safety (not display width).
 * Used by SendMessage summary coerce: `So(n, VGr-1)+"…"`.
 */
function truncateSummaryChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  let slice = text.slice(0, maxChars)
  const last = slice.charCodeAt(maxChars - 1)
  // Drop lone high surrogate so we never cut mid-pair.
  if (last >= 0xd800 && last <= 0xdbff) {
    slice = slice.slice(0, -1)
  }
  return slice
}

const SLIPPED_SUMMARY_CLOSE = '</summary>'
const SLIPPED_MESSAGE_OPENER_BARE = '<parameter name="message">'
const SLIPPED_MESSAGE_OPENER_NS = '<antml:parameter name="message">'
const SLIPPED_UNREPAIRED_MARKUP_RE =
  /<(?:antml:)?parameter\b|<\/(?:antml:)?(?:parameter|invoke|function_calls|message)>/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** densable `fp`/`Cs` — first line, or the whole string if no `\n`. */
function firstLineOf(text: string): string {
  const nl = text.indexOf('\n')
  return nl === -1 ? text : text.slice(0, nl)
}

/** densable `fqS` — extracted message looks like a JSON object/array. */
function isSlippedJsonPayload(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return typeof parsed === 'object' && parsed !== null
  } catch {
    return false
  }
}

type SlippedOpenerForm = 'bare' | 'namespaced'
type SlippedUnrepaired = 'markup' | 'json'

type SlippedSummaryDetection = {
  split: { summary: string; message: string; openerForm: SlippedOpenerForm }
  unrepaired: SlippedUnrepaired | undefined
}

/**
 * densable U4f — detect a message that slipped past a `</summary>` closer
 * into the summary field (`message` absent/null; keys ⊆ dqS).
 */
function detectSlippedSummary(
  raw: unknown,
): SlippedSummaryDetection | undefined {
  if (!isPlainObject(raw)) return
  const { message, summary } = raw
  if (
    typeof raw.to !== 'string' ||
    (message !== undefined && message !== null) ||
    typeof summary !== 'string' ||
    !Object.keys(raw).every(key => SEND_MESSAGE_PARAM_SET.has(key))
  ) {
    return
  }
  let closer = summary.indexOf(SLIPPED_SUMMARY_CLOSE)
  while (closer !== -1) {
    let cursor = closer + SLIPPED_SUMMARY_CLOSE.length
    while (cursor < summary.length && /\s/.test(summary.charAt(cursor))) {
      cursor++
    }
    const openerForm: SlippedOpenerForm | undefined = summary.startsWith(
      SLIPPED_MESSAGE_OPENER_NS,
      cursor,
    )
      ? 'namespaced'
      : summary.startsWith(SLIPPED_MESSAGE_OPENER_BARE, cursor)
        ? 'bare'
        : undefined
    if (openerForm !== undefined) {
      const opener =
        openerForm === 'namespaced'
          ? SLIPPED_MESSAGE_OPENER_NS
          : SLIPPED_MESSAGE_OPENER_BARE
      const slipped = summary.slice(cursor + opener.length).trimEnd()
      if (slipped.trim().length === 0) return
      return {
        split: {
          summary: summary.slice(0, closer).trim(),
          message: slipped,
          openerForm,
        },
        unrepaired: SLIPPED_UNREPAIRED_MARKUP_RE.test(slipped)
          ? 'markup'
          : isSlippedJsonPayload(slipped)
            ? 'json'
            : undefined,
      }
    }
    closer = summary.indexOf(
      SLIPPED_SUMMARY_CLOSE,
      closer + SLIPPED_SUMMARY_CLOSE.length,
    )
  }
  return
}

/**
 * densable bMi — repaired slipped split only (`unrepaired === undefined`).
 * backfillObservableInput returns early when this is defined.
 */
export function getRepairedSlippedSummarySplit(
  raw: unknown,
):
  | { summary: string; message: string; openerForm: SlippedOpenerForm }
  | undefined {
  const detected = detectSlippedSummary(raw)
  return detected !== undefined && detected.unrepaired === undefined
    ? detected.split
    : undefined
}

/** densable QTl — `isSlippedSummarySplitEnabled` / `tengu_deep_feather` default true. */
export function isSlippedSummarySplitEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_deep_feather', true)
}

/**
 * densable vMi (236: yEi) — coerceInput.
 * applySplit default true (official `t=!0`); tool wires `QTl()`.
 */
export function coerceSendMessageInput(
  raw: unknown,
  { applySplit = true }: { applySplit?: boolean } = {},
): { input: Input; shapeClass: string } | null {
  if (!isPlainObject(raw)) return null
  let message = raw.message
  let summary = raw.summary
  const ops: string[] = []
  const detected = detectSlippedSummary(raw)
  const split = detected?.unrepaired === undefined ? detected?.split : undefined
  if (split !== undefined && applySplit) {
    message = split.message
    summary = split.summary
    ops.push(`split_slipped_summary_${split.openerForm}`)
  }
  if (
    typeof message === 'string' &&
    (typeof summary !== 'string' || summary.trim().length === 0)
  ) {
    const derived = firstLineOf(message.trim()).trim()
    if (derived.length > 0) {
      summary = derived
      ops.push('derive_summary')
    }
  }
  if (
    typeof summary === 'string' &&
    summary.length > SEND_MESSAGE_SUMMARY_MAX_CHARS
  ) {
    summary =
      truncateSummaryChars(summary, SEND_MESSAGE_SUMMARY_MAX_CHARS - 1) + '…'
    ops.push('truncate_summary')
  }
  const firstOp = ops[0]
  const shapeClass =
    detected?.unrepaired !== undefined
      ? `split_slipped_summary_${detected.split.openerForm}_unrepaired_${detected.unrepaired}`
      : split !== undefined && !applySplit
        ? `split_slipped_summary_${split.openerForm}_detect_only`
        : firstOp
  if (shapeClass === undefined) return null
  return {
    input: {
      ...(raw as Input),
      ...(message !== undefined && { message: message as Input['message'] }),
      summary: summary as Input['summary'],
    },
    shapeClass,
  }
}

/** densable jTl = fle+GRw (GRw=100); fle=200 → 300, same numeric cap as Agf. */
const SEND_MESSAGE_REQUEST_ID = z
  .string()
  .min(1, 'must be the request id being responded to')
  .regex(SEND_MESSAGE_TO_SINGLE_LINE_RE, 'must be a single-line request id')
  .regex(
    SEND_MESSAGE_TO_MAX_RE,
    `request id longer than any real one (max ${SEND_MESSAGE_TO_MAX_CHARS} characters)`,
  )

/** densable KRw */
const StructuredMessage = lazySchema(() =>
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('shutdown_request'),
      reason: z.string().optional(),
    }),
    z.object({
      type: z.literal('shutdown_response'),
      request_id: SEND_MESSAGE_REQUEST_ID,
      approve: semanticBoolean(),
      reason: z.string().optional(),
    }),
    z.object({
      type: z.literal('plan_approval_response'),
      request_id: SEND_MESSAGE_REQUEST_ID,
      approve: semanticBoolean(),
      feedback: z.string().optional(),
    }),
  ]),
)

const PLAIN_TEXT_MESSAGE = z.string().describe('Plain text message content')

/** densable idle_notification / teammate_terminated / task_* / shutdown_rejected */
const TEAMMATE_LIFECYCLE_FRAME_TYPES = new Set([
  'idle_notification',
  'teammate_terminated',
  'task_assignment',
  'task_completed',
  'shutdown_rejected',
])

function isTeammateLifecycleFrame(message: string): boolean {
  try {
    const parsed = jsonParse(message)
    return (
      parsed !== null &&
      typeof parsed === 'object' &&
      'type' in parsed &&
      typeof parsed.type === 'string' &&
      TEAMMATE_LIFECYCLE_FRAME_TYPES.has(parsed.type)
    )
  } catch {
    return false
  }
}

/**
 * densable E0m(uds) + FTl:
 *   T0m = E0m(true)  UDS + teams (union + default "")
 *   A0m = E0m(false) teams, no UDS (union)
 *   XRw = T0m.extend({message: string.default("")})  UDS, no teams
 *   YRw = A0m.extend({message: string})              no UDS, no teams
 * Do not call feature() in here — Bun forbids it inside lazySchema arrows.
 */
function sendMessageObjectSchema(uds: boolean, teams: boolean) {
  const toDesc = uds
    ? `Recipient: a name from ${LIST_AGENTS_TOOL_NAME} (append its " [ref]" only when a listing or an error shows one), a teammate name, "main", or a background agent's agentId`
    : 'Recipient: a background agent\'s name or agentId, a teammate name, or "main"'
  const unionMessage = z.union([PLAIN_TEXT_MESSAGE, StructuredMessage()])
  const message = teams
    ? uds
      ? unionMessage.optional().default('')
      : unionMessage
    : uds
      ? PLAIN_TEXT_MESSAGE.default('')
      : PLAIN_TEXT_MESSAGE
  return z.object({
    // densable 2.1.234 #11 / SEA kgf: b4a single-line + bVv unicode max Agf=300
    to: z
      .string()
      .regex(
        SEND_MESSAGE_TO_SINGLE_LINE_RE,
        'must be a single-line recipient name or address',
      )
      .regex(
        SEND_MESSAGE_TO_MAX_RE,
        `recipient longer than any listed name or address (max ${SEND_MESSAGE_TO_MAX_CHARS} characters)`,
      )
      .describe(toDesc),
    // densable 2.1.239 E0m summary describe — no longer "required when message is a string"
    summary: z
      .string()
      .max(SEND_MESSAGE_SUMMARY_MAX_CHARS)
      .optional()
      .describe(
        `A 5-10 word summary shown as a one-line preview in the UI. Defaults to the first line of a plain-text message; longer summaries are truncated to ${SEND_MESSAGE_SUMMARY_MAX_CHARS} characters rather than rejected.`,
      ),
    message,
    ...(uds
      ? {
          notify_when_idle: semanticBoolean(z.boolean().optional()).describe(
            'Ask a session ON THIS MACHINE to send you ONE notice when it next goes idle (finishes its turn with nothing queued) or exits — opt-in, one-shot, no polling. With a message: deliver it now AND subscribe. Without a message (omit it): a pure subscription that costs the other session nothing.',
          ),
        }
      : {}),
  })
}

const sendMessageInputSchemaUdsTeams = lazySchema(() =>
  sendMessageObjectSchema(true, true),
)
const sendMessageInputSchemaUdsPlain = lazySchema(() =>
  sendMessageObjectSchema(true, false),
)
const sendMessageInputSchemaTeams = lazySchema(() =>
  sendMessageObjectSchema(false, true),
)
const sendMessageInputSchemaPlain = lazySchema(() =>
  sendMessageObjectSchema(false, false),
)

type InputSchema = ReturnType<typeof sendMessageInputSchemaUdsTeams>

export type Input = z.infer<InputSchema>

export type MessageRouting = {
  sender: string
  senderColor?: string
  target: string
  targetColor?: string
  summary?: string
  content?: string
}

export type MessageOutput = {
  success: boolean
  message: string
  routing?: MessageRouting
  /** densable aqy — present only when mailbox write succeeded. */
  msg_id?: string
  /** densable errorClass — e.g. mailbox_write_failed / not_reachable. */
  errorClass?: string
  /**
   * densable agent-stopped resume: when the lifecycle was not awaited to a
   * finalText (async bg resume), expose the agent id for follow-up if the
   * task is unowned / owned by main.
   */
  resumedAgentId?: string
}

export type RequestOutput = {
  success: boolean
  message: string
  request_id: string
  target: string
  degradedClass?: string
  errorClass?: string
}

export type ResponseOutput = {
  success: boolean
  message: string
  request_id?: string
  /** densable: shutdown-approval continues exit even if mailbox write failed. */
  degradedClass?: string
  errorClass?: string
}

export type SendMessageToolOutput =
  | MessageOutput
  | RequestOutput
  | ResponseOutput

const UDS_INLINE_TOKEN_MARKER = '#token='

function stripInlineUdsToken(target: string): string {
  const markerIndex = target.indexOf(UDS_INLINE_TOKEN_MARKER)
  return markerIndex === -1 ? target : target.slice(0, markerIndex)
}

function hasInlineUdsToken(to: string): boolean {
  const addr = parseAddress(to)
  // Empty-token markers are still inline-token attempts. Observable input
  // redaction preserves "#token=" so cloned inputs remain rejected.
  return addr.scheme === 'uds' && addr.target.includes(UDS_INLINE_TOKEN_MARKER)
}

/** densable LPi — `"true"`/`"false"` literals, otherwise the value as-is. */
function lpi(value: unknown): unknown {
  return value === 'true' ? true : value === 'false' ? false : value
}

/** densable fWt / S$t — notify_when_idle present and LPi-true. */
function wantsNotifyWhenIdle(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false
  if (!('notify_when_idle' in input)) return false
  return (
    lpi((input as { notify_when_idle?: unknown }).notify_when_idle) === true
  )
}

export type OriginalSendMessageToolUseFields = {
  message: unknown
  notify_when_idle: unknown
}

/**
 * Official x0m / i$f — raw tool_use fields after vMi
 * (`o=vMi(n,{applySplit:QTl()}); i=o!==null&&jo(o.input)?o.input:n`).
 */
export function readOriginalSendMessageToolUse(
  assistantMessage: { message?: { content?: unknown } } | undefined,
  toolUseId: string | undefined,
): OriginalSendMessageToolUseFields | undefined {
  if (toolUseId === undefined) return
  const content = assistantMessage?.message?.content
  if (!Array.isArray(content)) return
  const block = content.find(
    (item): item is { type: string; id: string; input?: unknown } =>
      typeof item === 'object' &&
      item !== null &&
      (item as { type?: unknown }).type === 'tool_use' &&
      (item as { id?: unknown }).id === toolUseId,
  )
  if (block === undefined || block.type !== 'tool_use') return
  const raw = block.input
  if (typeof raw !== 'object' || raw === null) return
  const coerced = coerceSendMessageInput(raw, {
    applySplit: isSlippedSummarySplitEnabled(),
  })
  const source =
    coerced !== null && isPlainObject(coerced.input) ? coerced.input : raw
  if (!isPlainObject(source)) return
  return {
    message: 'message' in source ? source.message : undefined,
    notify_when_idle:
      'notify_when_idle' in source ? source.notify_when_idle : undefined,
  }
}

/** Official c3i / GRi. */
export function isNotifyWhenIdleStrippedByHandler(
  input: unknown,
  assistantMessage: { message?: { content?: unknown } } | undefined,
  toolUseId: string | undefined,
): boolean {
  return (
    !wantsNotifyWhenIdle(input) &&
    lpi(
      readOriginalSendMessageToolUse(assistantMessage, toolUseId)
        ?.notify_when_idle,
    ) === true
  )
}

/** Official C0m / blankCallCausedByHandler. */
export function blankCallCausedByHandler(
  input: unknown,
  assistantMessage: { message?: { content?: unknown } } | undefined,
  toolUseId: string | undefined,
): boolean {
  if (
    typeof input === 'object' &&
    input !== null &&
    typeof (input as { message?: unknown }).message === 'string' &&
    (input as { message: string }).message.trim().length > 0
  ) {
    return false
  }
  const original = readOriginalSendMessageToolUse(assistantMessage, toolUseId)
  return (
    (typeof original?.message === 'string' &&
      original.message.trim().length > 0) ||
    isNotifyWhenIdleStrippedByHandler(input, assistantMessage, toolUseId)
  )
}

/** Official QRw */
export const HANDLER_EMPTIED_MESSAGE_NO_REINTERPRET =
  'A permission handler emptied this message; nothing was sent, and no idle subscription was made (a blanked delivery is never reinterpreted as a pure subscription — send notify_when_idle without a message if that is what you want).'

/** Official eIw */
export const HANDLER_EMPTIED_MESSAGE =
  'A permission handler emptied this message; nothing was sent, and no idle subscription was made.'

/** Official R0m */
export const HANDLER_REWROTE_NOTHING_LEFT =
  'A permission handler rewrote this call so that nothing was left to send or subscribe; nothing was sent.'

const MESSAGE_MUST_NOT_BE_EMPTY = 'message must not be empty'

type UdsBlankGateResult = { data: { success: false; message: string } }

/**
 * Official GTl / udsBlankMessageGate.
 * `notify` is UTl.notify (wanted and not principal-refused).
 */
export function udsBlankMessageGate(args: {
  input: unknown
  plainMessage: string
  notify: boolean
  refusedForPrincipal: boolean
  assistantMessage: { message?: { content?: unknown } } | undefined
  toolUseId: string | undefined
  emit: (route: 'uds', errorClass: string) => void
}): UdsBlankGateResult | undefined {
  if (args.plainMessage.trim().length > 0) return
  if (
    blankCallCausedByHandler(args.input, args.assistantMessage, args.toolUseId)
  ) {
    args.emit('uds', 'handler_rewrite')
    if (wantsNotifyWhenIdle(args.input)) {
      return {
        data: {
          success: false,
          message: args.refusedForPrincipal
            ? HANDLER_EMPTIED_MESSAGE
            : HANDLER_EMPTIED_MESSAGE_NO_REINTERPRET,
        },
      }
    }
    return { data: { success: false, message: HANDLER_REWROTE_NOTHING_LEFT } }
  }
  if (!args.notify) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const idle =
      require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    if (args.refusedForPrincipal) {
      idle.noteSubscribeRefusedPrincipal()
    }
    args.emit(
      'uds',
      args.refusedForPrincipal ? 'permission_denied' : 'empty_message',
    )
    return {
      data: {
        success: false,
        message: args.refusedForPrincipal
          ? idle.NOTIFY_WHEN_IDLE_MAIN_ONLY
          : MESSAGE_MUST_NOT_BE_EMPTY,
      },
    }
  }
  return
}

function emitUdsBlankGate(route: 'uds', errorClass: string): void {
  logForDebugging(`[send_message_delivery] ${route} ${errorClass}`)
}

function classifyUdsIdleFlags(
  input: unknown,
  deps: Pick<ToolDeps, 'agentId'>,
): { notify: boolean; refusedForPrincipal: boolean } {
  const wanted = wantsNotifyWhenIdle(input)
  const refusedForPrincipal = wanted && isNotifyWhenIdlePrincipalRefused(deps)
  return { notify: wanted && !refusedForPrincipal, refusedForPrincipal }
}

function applyUdsBlankMessageGate(
  input: unknown,
  plainMessage: string,
  deps: Pick<ToolDeps, 'agentId'>,
  toolUseId: string | undefined,
  assistantMessage: { message?: { content?: unknown } } | undefined,
): UdsBlankGateResult | undefined {
  const flags = classifyUdsIdleFlags(input, deps)
  return udsBlankMessageGate({
    input,
    plainMessage,
    notify: flags.notify,
    refusedForPrincipal: flags.refusedForPrincipal,
    assistantMessage,
    toolUseId,
    emit: emitUdsBlankGate,
  })
}

function appendHandlerStrippedIdleNote(message: string): string {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const idle =
    require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  idle.noteSubscribeStrippedByHandler()
  return `${message}\n${idle.NO_IDLE_SUB_HANDLER_STRIPPED_EITHER}`
}

/** densable VRi — main conversation only (not subagent / teammate). */
function isNotifyWhenIdlePrincipalRefused(
  context: Pick<ToolDeps, 'agentId'>,
): boolean {
  if (context.agentId !== undefined) return true
  if (getAgentContext()?.agentType === 'teammate') return true
  if (isTeammate()) return true
  return false
}

function plainMessageText(message: Input['message']): string {
  return typeof message === 'string' ? message : ''
}

/**
 * densable subscribe after optional UDS text delivery.
 * Restricts to on-this-machine UDS targets (U2f).
 */
async function maybeSubscribePeerIdle(opts: {
  to: string
  socketPath: string
  displayLabel?: string
  fromMode?: 'bypass' | 'prompting'
  context: Pick<ToolDeps, 'agentId'>
}): Promise<{
  ok: boolean
  modelLine: string
  displayLine: string
  errorClass?: string
  degradedClass?: string
}> {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const idle =
    require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
  /* eslint-enable @typescript-eslint/no-require-imports */

  if (isNotifyWhenIdlePrincipalRefused(opts.context)) {
    return {
      ok: false,
      modelLine: idle.NOTIFY_WHEN_IDLE_MAIN_ONLY,
      displayLine: idle.NO_IDLE_SUB_MAIN_ONLY,
      errorClass: 'permission_denied',
    }
  }

  let peerRecord: { pid?: number; features?: string[] } | null = null
  try {
    const { listLiveSessionRecords } =
      require('src/utils/concurrentSessions.js') as typeof import('src/utils/concurrentSessions.js')
    const live = await listLiveSessionRecords()
    const hit = live.find(r => r.messagingSocketPath === opts.socketPath)
    if (hit) {
      peerRecord = {
        pid: hit.pid,
        ...(hit.features !== undefined ? { features: hit.features } : {}),
      }
    }
  } catch (registryErr) {
    logStructuredDeliveryFailure({
      scope: 'local',
      route: 'uds',
      target: opts.to,
      errorClass: 'peer_registry_unreadable',
      detail: errorMessage(registryErr),
    })
    peerRecord = null
  }

  const result = await idle.subscribeToPeerIdle(opts.socketPath, {
    fromMode: opts.fromMode,
    label: opts.displayLabel ?? opts.to,
    peerRecord,
    peerRegistryReadable: peerRecord != null,
  })
  const modelLine = result.ok
    ? idle.idleSubscribedLine(
        opts.displayLabel ?? opts.to,
        result.peerKnownCapable,
      )
    : idle.idleSubscribeFailedLine(result)
  const displayLine = idle.idleSubscribeDisplayLine(
    opts.displayLabel ?? opts.to,
    result,
  )
  if (result.ok) {
    return { ok: true, modelLine, displayLine }
  }
  const cls = idle.idleSubscribeErrorClass(result.reason)
  const degraded =
    result.reason === 'send-uncertain' ||
    result.reason === 'requester-refuses-inbound' ||
    result.reason === 'cap'
  return {
    ok: false,
    modelLine,
    displayLine,
    ...(degraded ? { degradedClass: cls } : { errorClass: cls }),
  }
}

/**
 * Refuse delivery when recipient is a background observer (or its observer
 * status cannot be verified from sidecar).
 */
const OBSERVER_RECIPIENT_REFUSE = {
  data: {
    success: false as const,
    message:
      'That agent cannot receive messages (it is a background observer, or its status could not be verified).',
  },
}

/**
 * agent-live|stopped|evicted gate: refuse observer recipients (task id,
 * live task, or sidecar metadata). Unreadable metadata also refuses.
 */
async function refuseIfObserverRecipient(
  agentId: string,
  task: unknown,
): Promise<typeof OBSERVER_RECIPIENT_REFUSE | null> {
  if (isObserverTaskId(agentId) || isObserverAgentTask(task)) {
    return OBSERVER_RECIPIENT_REFUSE
  }
  try {
    const meta = await readAgentMetadata(asAgentId(agentId))
    if (meta?.isObserver === true) {
      return OBSERVER_RECIPIENT_REFUSE
    }
  } catch (metaErr) {
    // meta unreadable → refuse (cannot verify non-observer)
    logStructuredDeliveryFailure({
      scope: 'local',
      route: 'local-agent',
      target: agentId,
      errorClass: 'observer_metadata_unreadable',
      detail: errorMessage(metaErr),
    })
    return OBSERVER_RECIPIENT_REFUSE
  }
  return null
}

/**
 * Sanitize display name for origin.name (max 64 graphemes).
 */
function sanitizePeerOriginName(name: string): string {
  const cleaned = name.replace(/[\p{Cf}\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/gu, '').trim()
  const chars = [...cleaned]
  return chars.length > 64 ? `${chars.slice(0, 64).join('')}…` : cleaned
}

/**
 * densable Ce (2.1.251 #17): sender address + display label.
 *
 * Order:
 *   1. teammate agentContext.agentName → from and displayName = name
 *   2. agentNameRegistry id match → from and displayName = name
 *   3. in_process_teammate task → from and displayName = identity.agentName
 *   4. else from = agent id; displayName = local_agent ? agentType : id
 *
 * `from` is name or id — never agentType. agentType is only displayName
 * when the task is local_agent.
 *
 * Exported for unit tests.
 */
export function resolveSenderDisplayName(
  context: ToolUseContext,
  senderAgentId: string,
): { from: string; displayName: string } {
  // Prefer ALS when the running agent is a teammate (SendMessage from
  // in-process/tmux teammate loop). Live identity even when registry/task lag.
  const agentCtx = getAgentContext()
  if (agentCtx?.agentType === 'teammate' && agentCtx.agentName) {
    return { from: agentCtx.agentName, displayName: agentCtx.agentName }
  }

  const appState = context.getAppState()
  for (const [name, id] of appState.agentNameRegistry ?? []) {
    if (id === senderAgentId) return { from: name, displayName: name }
  }
  const task = appState.tasks[senderAgentId]
  if (isInProcessTeammateTask(task) && task.identity.agentName) {
    return {
      from: task.identity.agentName,
      displayName: task.identity.agentName,
    }
  }
  return {
    from: senderAgentId,
    displayName: isLocalAgentTask(task) ? task.agentType : senderAgentId,
  }
}

/**
 * Peer when context.agentId (sender task) is set; else coordinator.
 * Main-thread SendMessage has no agentId → coordinator.
 */
function resolveSendMessageOriginAndBody(
  context: ToolUseContext,
  message: string,
): {
  origin:
    | { kind: 'coordinator' }
    | {
        kind: 'peer'
        from: string
        senderTaskId: string
        name?: string
        body: string
        lineage: 'descendant'
      }
  body: string
} {
  const als = getAgentContext()
  // densable Hco: peer when sender task is set. Analog Explore can miss
  // context.agentId; ALS still has the running subagent (Image 34 Wr).
  const senderTaskId =
    context.agentId ??
    (als?.agentType === 'subagent' || als?.agentType === 'teammate'
      ? als.agentId
      : undefined)
  if (!senderTaskId) {
    return { origin: { kind: 'coordinator' }, body: message }
  }
  const { from, displayName } = resolveSenderDisplayName(context, senderTaskId)
  const name = sanitizePeerOriginName(
    als?.agentType === 'subagent' && als.subagentName
      ? als.subagentName
      : displayName,
  )
  const bodyEscaped = escapeAgentMessageBody(message)
  return {
    origin: {
      kind: 'peer',
      from,
      senderTaskId,
      ...(name ? { name } : {}),
      body: bodyEscaped,
      lineage: 'descendant',
    },
    body: wrapAgentMessageEnvelope(from, message),
  }
}

function recipientForDisplay(to: string): string {
  const addr = parseAddress(to)
  if (addr.scheme !== 'uds') return to
  return `uds:${stripInlineUdsToken(addr.target)}`
}

function redactInlineUdsTokenForRejection(to: string): string {
  const addr = parseAddress(to)
  if (addr.scheme !== 'uds') return to
  const markerIndex = addr.target.indexOf(UDS_INLINE_TOKEN_MARKER)
  if (markerIndex === -1) return to
  return `uds:${addr.target.slice(0, markerIndex)}${UDS_INLINE_TOKEN_MARKER}`
}

function redactObservableInlineUdsToken(input: { to: string }): void {
  if (!hasInlineUdsToken(input.to)) return
  input.to = redactInlineUdsTokenForRejection(input.to)
}

function findTeammateColor(
  appState: {
    teamContext?: { teammates: { [id: string]: { color?: string } } }
  },
  name: string,
): string | undefined {
  const teammates = appState.teamContext?.teammates
  if (!teammates) return undefined
  for (const teammate of Object.values(teammates)) {
    if ('name' in teammate && (teammate as { name: string }).name === name) {
      return teammate.color
    }
  }
  return undefined
}

async function handleMessage(
  recipientName: string,
  content: string,
  summary: string | undefined,
  context: ToolUseContext,
): Promise<{ data: MessageOutput }> {
  const appState = context.getAppState()
  const teamName = getTeamName(appState.teamContext)
  const senderName =
    getAgentName() || (isTeammate() ? 'teammate' : TEAM_LEAD_NAME)
  const senderColor = getTeammateColor()

  // densable dO → msg_id | undefined; only success when write lands.
  const msgId = await writeToMailbox(
    recipientName,
    {
      from: senderName,
      text: content,
      summary,
      timestamp: new Date().toISOString(),
      color: senderColor,
    },
    teamName,
  )

  if (msgId === undefined) {
    logStructuredDeliveryFailure({
      scope: 'local',
      route: 'mailbox',
      target: recipientName,
      errorClass: 'mailbox_write_failed',
      detail: `writeToMailbox returned undefined for team=${teamName ?? 'default'}`,
    })
    return {
      data: {
        success: false,
        message: `Failed to write to ${recipientName}'s inbox — nothing was sent. Try again, or message the lead.`,
        errorClass: 'mailbox_write_failed',
      },
    }
  }

  // Official 2.1.331 `nni` — wake idle in-process teammate immediately after write.
  wakeIdleTeammate(appState.tasks, recipientName, teamName)

  const recipientColor = findTeammateColor(appState, recipientName)

  // Official 2.1.334 (#260): tell Claude when a team-lead inbox will not be
  // read because the session has no teammate, and remind it that a busy
  // teammate or team lead reads mailbox messages only after its current turn ends.
  const normalizedRecipient = recipientName.trim().toLowerCase()
  const teammatesMap = appState.teamContext?.teammates ?? {}
  const hasNonLeadTeammate = Object.values(teammatesMap).some(
    member => member.name !== TEAM_LEAD_NAME && member.tmuxPaneId !== 'leader',
  )
  const mailboxMessage =
    normalizedRecipient === TEAM_LEAD_NAME &&
    appState.teamContext?.isLeader !== false &&
    appState.teamContext !== undefined &&
    !hasNonLeadTeammate
      ? `Message saved to ${TEAM_LEAD_NAME}'s inbox, but ${TEAM_LEAD_NAME} will not read it until this session has a teammate. Send to "main" to reach it.`
      : `Message sent to ${recipientName}'s inbox. If ${recipientName} is busy, it will not see this message until its current turn ends.`

  // densable vKg: routing.content = Bs(t, 50) — full body lives only in the
  // mailbox write above; tool_result / replay must not re-embed the whole message.
  return {
    data: {
      success: true,
      message: mailboxMessage,
      msg_id: msgId,
      routing: {
        sender: senderName,
        senderColor,
        target: `@${recipientName}`,
        targetColor: recipientColor,
        summary,
        content: truncate(content, 50),
      },
    },
  }
}

async function handleShutdownRequest(
  targetName: string,
  reason: string | undefined,
  context: ToolUseContext,
): Promise<{ data: RequestOutput }> {
  const appState = context.getAppState()
  const teamName = getTeamName(appState.teamContext)
  const senderName = getAgentName() || TEAM_LEAD_NAME
  const requestId = generateRequestId('shutdown', targetName)

  // Official 2.1.328 (`chunk@325838323.js @56050`): only the team lead may send
  // shutdown_request when lead key verification is active for this session or
  // the target inbox is lead-signed.
  if (
    getActiveLeadVerifyKey() !== undefined ||
    (senderName !== TEAM_LEAD_NAME &&
      hasTeamLeadEntryKeyForInbox(getInboxPath(targetName, teamName)))
  ) {
    return {
      data: {
        success: false,
        message: `Only the team lead can ask a teammate to shut down. Nothing was sent to ${targetName}. Ask the team lead to do it.`,
        request_id: requestId,
        target: targetName,
        degradedClass: 'shutdown_refused',
      },
    }
  }

  if (!getDynamicTeamContext()) {
    recordPendingShutdownRequest(
      requestId,
      targetName,
      senderName === TEAM_LEAD_NAME,
    )
  }

  const shutdownMessage = createShutdownRequestMessage({
    requestId,
    from: senderName,
    reason,
  })

  const msgId = await writeToMailbox(
    targetName,
    {
      from: senderName,
      text: jsonStringify(shutdownMessage),
      timestamp: new Date().toISOString(),
      color: getTeammateColor(),
    },
    teamName,
  )

  if (msgId === undefined) {
    removePendingShutdownRequest(requestId)
    logStructuredDeliveryFailure({
      scope: 'local',
      route: 'mailbox',
      target: targetName,
      errorClass: 'mailbox_write_failed',
      detail: `shutdown_request writeToMailbox failed for requestId=${requestId}`,
    })
    return {
      data: {
        success: false,
        message: `Failed to write the shutdown request to ${targetName}'s inbox — nothing was sent.`,
        request_id: requestId,
        target: targetName,
        errorClass: 'mailbox_write_failed',
      },
    }
  }

  // Official 2.1.331 `nni` — wake idle in-process teammate immediately after shutdown_request.
  wakeIdleTeammate(appState.tasks, targetName, teamName)

  return {
    data: {
      success: true,
      message: `Shutdown request sent to ${targetName}. Request ID: ${requestId}`,
      request_id: requestId,
      target: targetName,
    },
  }
}

async function handleShutdownApproval(
  requestId: string,
  context: ToolUseContext,
): Promise<{ data: ResponseOutput }> {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { getTeammateContext } =
    require('src/utils/teammateContext.js') as typeof import('src/utils/teammateContext.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  const teammateContext = getTeammateContext()
  if (teammateContext === undefined && !getDynamicTeamContext()) {
    throw new Error(
      'Only a teammate can approve a shutdown request, and this session is not running as one. Nothing was sent. To shut down a teammate, send that teammate a shutdown_request message. The teammate is the one that approves it.',
    )
  }

  const teamName = getTeamName()
  const agentId = getAgentId()
  const agentName = getAgentName() || 'teammate'

  // Official 2.1.331 (`@349666000`): BOTH in-process teammates
  // (`teammateContext !== undefined`) AND pane teammates with an active lead
  // verify key must only approve shutdown_request IDs recorded from team lead.
  if (
    (teammateContext !== undefined || getActiveLeadVerifyKey() !== undefined) &&
    !hasPendingShutdownRequestForAddressee(
      requestId,
      teammateContext?.agentName ?? agentName,
    )
  ) {
    return {
      data: {
        success: false,
        message:
          'No shutdown request with that ID from your team lead has reached this session, so nothing was done and you keep running. If your team lead asked you to shut down, reply with the requestId copied exactly from its message.',
        request_id: requestId,
        degradedClass: 'shutdown_refused',
      },
    }
  }

  logForDebugging(
    `[SendMessageTool] handleShutdownApproval: teamName=${teamName}, agentId=${agentId}, agentName=${agentName}`,
  )

  let ownPaneId: string | undefined
  let ownBackendType: BackendType | undefined
  if (teamName) {
    const teamFile = await readTeamFileAsync(teamName)
    if (teamFile && agentId) {
      const selfMember = teamFile.members.find(m => m.agentId === agentId)
      if (selfMember) {
        // Official 2.1.331: guard stale shutdown frames from before this
        // teammate joined (e.g. respawned with the same name).
        const reqTsMatch = /^shutdown-(\d{10,20})@/.exec(requestId)
        if (reqTsMatch?.[1]) {
          const reqTsIso = new Date(Number(reqTsMatch[1])).toISOString()
          if (await isShutdownFrameStale(teamName, agentId, reqTsIso)) {
            return {
              data: {
                success: false,
                message:
                  'Ignoring stale shutdown request sent before this teammate joined. Nothing was done and you keep running.',
                request_id: requestId,
                degradedClass: 'shutdown_refused',
              },
            }
          }
        }
        ownPaneId = selfMember.tmuxPaneId
        ownBackendType = selfMember.backendType
      }
    }
  }

  const approvedMessage = createShutdownApprovedMessage({
    requestId,
    from: agentName,
    paneId: ownPaneId,
    backendType: ownBackendType,
  })

  // densable Pqb: still exit on approval; degrade message if mailbox write fails.
  const confirmMsgId = await writeToMailbox(
    TEAM_LEAD_NAME,
    {
      from: agentName,
      text: jsonStringify(approvedMessage),
      timestamp: new Date().toISOString(),
      color: getTeammateColor(),
    },
    teamName,
  )
  const confirmationNote =
    confirmMsgId === undefined
      ? "The confirmation could not be written to team-lead's inbox."
      : 'Sent confirmation to team-lead.'
  if (confirmMsgId === undefined) {
    logStructuredDeliveryFailure({
      scope: 'local',
      route: 'mailbox',
      target: TEAM_LEAD_NAME,
      errorClass: 'mailbox_write_failed',
      detail: `shutdown_approved confirmation write failed for requestId=${requestId} from=${agentName}`,
    })
  }
  const degraded =
    confirmMsgId === undefined
      ? ({ degradedClass: 'mailbox_write_failed' } as const)
      : undefined

  if (teammateContext !== undefined) {
    logForDebugging(
      `[SendMessageTool] In-process teammate ${agentName} approving shutdown - aborting its own loop`,
    )
    teammateContext.abortController.abort()
  } else if (ownBackendType === 'in-process') {
    logForDebugging(
      `[SendMessageTool] In-process teammate ${agentName} approving shutdown - signaling abort`,
    )

    if (agentId) {
      const appState = context.getAppState()
      const task = findTeammateTaskByAgentId(agentId, appState.tasks)
      if (task?.abortController) {
        task.abortController.abort()
        logForDebugging(
          `[SendMessageTool] Aborted controller for in-process teammate ${agentName}`,
        )
      } else {
        logForDebugging(
          `[SendMessageTool] Warning: Could not find task/abortController for ${agentName}`,
        )
      }
    }
  } else {
    if (agentId) {
      const appState = context.getAppState()
      const task = findTeammateTaskByAgentId(agentId, appState.tasks)
      if (task?.abortController) {
        logForDebugging(
          `[SendMessageTool] Fallback: Found in-process task for ${agentName} via AppState, aborting`,
        )
        task.abortController.abort()

        return {
          data: {
            success: true,
            message: `Shutdown approved (fallback path). Agent ${agentName} is now exiting.`,
            request_id: requestId,
            ...degraded,
          },
        }
      }
    }

    setImmediate(async () => {
      await gracefulShutdown(0, 'other')
    })
  }

  return {
    data: {
      success: true,
      message: `Shutdown approved. ${confirmationNote} Agent ${agentName} is now exiting.`,
      request_id: requestId,
      ...degraded,
    },
  }
}

async function handleShutdownRejection(
  requestId: string,
  reason: string,
): Promise<{ data: ResponseOutput }> {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { getTeammateContext } =
    require('src/utils/teammateContext.js') as typeof import('src/utils/teammateContext.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  const teammateContext = getTeammateContext()
  if (teammateContext === undefined && !getDynamicTeamContext()) {
    throw new Error(
      'Only a teammate can reject a shutdown request, and this session is not running as one. Nothing was sent.',
    )
  }

  const teamName = getTeamName()
  const agentId = getAgentId()
  const agentName = getAgentName() || 'teammate'

  // E-M2: Apply matching pending-request verification to handleShutdownRejection
  // (parity with handleShutdownApproval) so forged or unknown requestIds are refused.
  if (
    (teammateContext !== undefined || getActiveLeadVerifyKey() !== undefined) &&
    !hasPendingShutdownRequestForAddressee(
      requestId,
      teammateContext?.agentName ?? agentName,
    )
  ) {
    logStructuredDeliveryFailure({
      scope: 'local',
      route: 'mailbox',
      target: TEAM_LEAD_NAME,
      errorClass: 'shutdown_refused',
      detail: `unverified shutdown rejection requestId=${requestId} agent=${teammateContext?.agentName ?? agentName}`,
    })
    return {
      data: {
        success: false,
        message:
          'No shutdown request with that ID from your team lead has reached this session, so nothing was sent. If your team lead asked you to shut down, reply with the requestId copied exactly from its message.',
        request_id: requestId,
        degradedClass: 'shutdown_refused',
      },
    }
  }

  if (teamName && agentId) {
    const teamFile = await readTeamFileAsync(teamName)
    const selfMember = teamFile?.members.find(m => m.agentId === agentId)
    if (selfMember) {
      const reqTsMatch = /^shutdown-(\d{10,20})@/.exec(requestId)
      if (reqTsMatch?.[1]) {
        const reqTsIso = new Date(Number(reqTsMatch[1])).toISOString()
        if (await isShutdownFrameStale(teamName, agentId, reqTsIso)) {
          logStructuredDeliveryFailure({
            scope: 'local',
            route: 'mailbox',
            target: TEAM_LEAD_NAME,
            errorClass: 'shutdown_refused',
            detail: `stale shutdown rejection requestId=${requestId} agent=${agentId}`,
          })
          return {
            data: {
              success: false,
              message:
                'Ignoring stale shutdown request sent before this teammate joined. Nothing was sent.',
              request_id: requestId,
              degradedClass: 'shutdown_refused',
            },
          }
        }
      }
    }
  }

  const rejectedMessage = createShutdownRejectedMessage({
    requestId,
    from: agentName,
    reason,
  })

  const msgId = await writeToMailbox(
    TEAM_LEAD_NAME,
    {
      from: agentName,
      text: jsonStringify(rejectedMessage),
      timestamp: new Date().toISOString(),
      color: getTeammateColor(),
    },
    teamName,
  )

  if (msgId === undefined) {
    logStructuredDeliveryFailure({
      scope: 'local',
      route: 'mailbox',
      target: TEAM_LEAD_NAME,
      errorClass: 'mailbox_write_failed',
      detail: `shutdown_rejected writeToMailbox failed for requestId=${requestId} from=${agentName}`,
    })
    return {
      data: {
        success: false,
        message:
          "Failed to write the shutdown rejection to team-lead's inbox — nothing was sent. Try again.",
        request_id: requestId,
        errorClass: 'mailbox_write_failed',
      },
    }
  }

  return {
    data: {
      success: true,
      message: `Shutdown rejected. Reason: "${truncate(reason, 50)}". Continuing to work.`,
      request_id: requestId,
    },
  }
}

/**
 * Format a plan_approval_response for local_agent queue/resume delivery.
 * Mirrors densable Ejr wording so the subagent can proceed or revise.
 */
function formatPlanApprovalForLocalAgent(
  approved: boolean,
  requestId: string,
  feedback?: string,
): string {
  if (approved) {
    const base = feedback
      ? `[Plan Approved] ${feedback}`
      : '[Plan Approved] You can now proceed with implementation'
    return `${base} (request_id=${requestId})`
  }
  return `[Plan Rejected] ${feedback || 'Please revise your plan'} (request_id=${requestId})`
}

/**
 * densable Hco local_agent path: name registry or raw createAgentId →
 * queue when running, resume when stopped/evicted. Returns null when `to`
 * is not a local subagent address (teammate names fall through to mailbox).
 * Gold has no local_agent mFu: plan_approval_response is Ejr text only.
 * Mode inherit stays on mailbox tQg (handlePlanApproval).
 */
async function tryDeliverToLocalAgent(
  to: string,
  message: string,
  context: ToolUseContext,
  canUseTool: Parameters<NonNullable<Tool['call']>>[2],
  assistantMessage: Parameters<NonNullable<Tool['call']>>[3],
): Promise<{ data: MessageOutput } | null> {
  if (to === '*' || to === MAIN_RECIPIENT) {
    return null
  }
  const appState = context.getAppState()
  const parsedTo = parseNameRef(to)
  const registeredExact = appState.agentNameRegistry?.get(to)
  const registeredBare = parsedTo
    ? appState.agentNameRegistry?.get(parsedTo.name)
    : undefined
  // `Name [ref]` only stays local when the ref matches this subagent.
  // Otherwise fall through so a UDS/bridge peer with that listing ref wins.
  if (
    parsedTo &&
    registeredBare &&
    !registeredExact &&
    !listingRefMatchesCandidate(
      { kind: 'subagent', id: registeredBare },
      parsedTo.ref,
    )
  ) {
    return null
  }
  const registered = registeredExact ?? registeredBare
  const agentId = registered ?? toAgentId(parsedTo?.name ?? to)
  if (!agentId) {
    return null
  }
  const task = appState.tasks[agentId]
  if (isLocalAgentTask(task) && !isMainSessionTask(task)) {
    const observerRefuse = await refuseIfObserverRecipient(agentId, task)
    if (observerRefuse) return observerRefuse
    if (isAgentStoppedByPerson(agentId, task.stoppedByUser)) {
      return {
        data: {
          success: false,
          message: `Agent "${to}" was stopped by the user and was not resumed. Treat its work as cancelled; only start a new agent for it if the user explicitly asks.`,
        },
      }
    }
    const setAppState = context.setAppStateForTasks ?? context.setAppState
    const { origin: sendOrigin, body: sendBody } =
      resolveSendMessageOriginAndBody(context, message)
    if (task.status === 'running') {
      queuePendingMessage(agentId, sendBody, setAppState, {
        isMeta: true,
        origin: sendOrigin,
      })
      return {
        data: {
          success: true,
          message: `Message queued for delivery to ${to} at its next tool round.`,
        },
      }
    }
    const sessionMainLoopModel =
      appState.mainLoopModelForSession ??
      appState.mainLoopModel ??
      context.options?.mainLoopModel
    const sessionPermissionMode = appState.toolPermissionContext?.mode
    try {
      // densable agent-stopped → Y8a = X8a(..., "reply"): awaitCompletion + D5f.
      // No continueInterruptedTurn — always append the SendMessage body and re-run.
      const result = await resumeAgentBackground({
        agentId,
        prompt: sendBody,
        toolUseContext: context,
        canUseTool,
        invokingRequestId: assistantMessage?.requestId as string | undefined,
        promptOrigin: sendOrigin,
        promptIsMeta: true,
        // densable X8a(K="reply") awaits lifecycle → finalText for D5f
        awaitCompletion: true,
        // Official 2.1.327 (#424 / #510): thread caller + session model/permission mode
        callerAgentId: context.agentId,
        sessionMainLoopModel,
        sessionPermissionMode,
      })
      const blockedWait = result.finalText !== undefined
      const after = context.getAppState().tasks[agentId]
      const exposeResumedId =
        !blockedWait &&
        (!isLocalAgentTask(after) ||
          !after.ownerAgentId ||
          after.ownerAgentId === getMainThreadAgentId())
      return {
        data: {
          success: true,
          message: formatResumedAgentMessage(to, result.finalText),
          ...(exposeResumedId ? { resumedAgentId: agentId } : {}),
        },
      }
    } catch (e) {
      logStructuredDeliveryFailure({
        scope: 'local',
        route: 'local-agent',
        target: to,
        errorClass: 'local_agent_resume_failed',
        detail: errorMessage(e),
      })
      return {
        data: {
          success: false,
          message: `Agent "${to}" is stopped (${task.status}) and could not be resumed: ${errorMessage(e)}`,
          errorClass: 'local_agent_resume_failed',
        },
      }
    }
  }
  if (!task || !isLocalAgentTask(task)) {
    // Official 2.1.334 (#258): a running workflow agent takes no messages and must
    // not be resumed outside the workflow (which would run a second copy).
    if (findRunningWorkflowAgent(agentId, appState.tasks)) {
      return {
        data: {
          success: false,
          message: `Agent ${agentId} is still running in a workflow and takes no messages. TaskStop with its ID, from the main conversation, stops it.`,
        },
      }
    }
    const observerRefuse = await refuseIfObserverRecipient(agentId, task)
    if (observerRefuse) return observerRefuse
    const { origin: sendOrigin, body: sendBody } =
      resolveSendMessageOriginAndBody(context, message)
    const sessionMainLoopModel =
      appState.mainLoopModelForSession ??
      appState.mainLoopModel ??
      context.options?.mainLoopModel
    const sessionPermissionMode = appState.toolPermissionContext?.mode
    try {
      // densable agent-evicted cold path — same Y8a reply await + D5f surface
      const result = await resumeAgentBackground({
        agentId,
        prompt: sendBody,
        toolUseContext: context,
        canUseTool,
        invokingRequestId: assistantMessage?.requestId as string | undefined,
        promptOrigin: sendOrigin,
        promptIsMeta: true,
        awaitCompletion: true,
        // Official 2.1.327 (#424 / #510): thread caller + session model/permission mode
        callerAgentId: context.agentId,
        sessionMainLoopModel,
        sessionPermissionMode,
      })
      const blockedWait = result.finalText !== undefined
      return {
        data: {
          success: true,
          message: formatResumedAgentMessage(to, result.finalText),
          // densable: ...I?{}:{resumedAgentId:S} when no finalText
          ...(!blockedWait ? { resumedAgentId: agentId } : {}),
        },
      }
    } catch (e) {
      logStructuredDeliveryFailure({
        scope: 'local',
        route: 'local-agent',
        target: to,
        errorClass: 'local_agent_evicted_resume_failed',
        detail: errorMessage(e),
      })
      return {
        data: {
          success: false,
          message: `Agent "${to}" is registered but has no transcript to resume. It may have been cleaned up. (${errorMessage(e)})`,
          errorClass: 'local_agent_evicted_resume_failed',
        },
      }
    }
  }
  return null
}

const MISSING_PLAN_DIGEST_PANE_NOTE =
  ' No single plan is on record for this request, so this teammate may refuse the approval and ask again. If that keeps happening, ask the user to run /clear.'

async function handlePlanApproval(
  recipientName: string,
  requestId: string,
  context: ToolUseContext,
  feedback?: string,
): Promise<{ data: ResponseOutput }> {
  const appState = context.getAppState()
  const teamName = appState.teamContext?.teamName

  if (!isTeamLead(appState.teamContext)) {
    throw new Error(
      'Only the team lead can approve plans. Teammates cannot approve their own or other plans.',
    )
  }

  const leaderMode = appState.toolPermissionContext.mode
  const modeToInherit = leaderMode === 'plan' ? 'default' : leaderMode
  // Official 2.1.331 `gn` / `fnl`: attach SHA-256 planDigest when on record.
  const planDigest = getShownPlanDigest(requestId)
  const targetEntry = Object.values(appState.teamContext?.teammates ?? {}).find(
    t => t.name.toLowerCase() === recipientName.toLowerCase(),
  )
  const targetPane =
    targetEntry?.tmuxPaneId ??
    (teamName
      ? (await readTeamFileAsync(teamName))?.members.find(
          m => m.name.toLowerCase() === recipientName.toLowerCase(),
        )?.tmuxPaneId
      : undefined)
  const isPaneTeammate =
    targetPane !== undefined &&
    targetPane !== 'in-process' &&
    targetPane !== 'leader'

  // Official 2.1.331 `gn`: include feedback and planDigest when present
  const approvalResponse = {
    type: 'plan_approval_response',
    requestId,
    approved: true,
    ...(feedback !== undefined ? { feedback } : {}),
    timestamp: new Date().toISOString(),
    permissionMode: modeToInherit,
    ...(planDigest !== undefined ? { planDigest } : {}),
  }

  const msgId = await writeToMailbox(
    recipientName,
    {
      from: TEAM_LEAD_NAME,
      text: jsonStringify(approvalResponse),
      timestamp: new Date().toISOString(),
    },
    teamName,
  )

  if (msgId === undefined) {
    logStructuredDeliveryFailure({
      scope: 'local',
      route: 'mailbox',
      target: recipientName,
      errorClass: 'mailbox_write_failed',
      detail: `plan_approval writeToMailbox failed for requestId=${requestId}`,
    })
    return {
      data: {
        success: false,
        message: `Failed to write the plan approval to ${recipientName}'s inbox — nothing was sent. Try again.`,
        request_id: requestId,
        errorClass: 'mailbox_write_failed',
      },
    }
  }

  wakeIdleTeammate(appState.tasks, recipientName, teamName)

  return {
    data: {
      success: true,
      message: `Plan approved for ${recipientName}. They will receive the approval and can proceed with implementation.${planDigest === undefined && isPaneTeammate ? MISSING_PLAN_DIGEST_PANE_NOTE : ''}`,
      request_id: requestId,
    },
  }
}

async function handlePlanRejection(
  recipientName: string,
  requestId: string,
  feedback: string,
  context: ToolUseContext,
): Promise<{ data: ResponseOutput }> {
  const appState = context.getAppState()
  const teamName = appState.teamContext?.teamName

  if (!isTeamLead(appState.teamContext)) {
    throw new Error(
      'Only the team lead can reject plans. Teammates cannot reject their own or other plans.',
    )
  }

  const rejectionResponse = {
    type: 'plan_approval_response',
    requestId,
    approved: false,
    feedback,
    timestamp: new Date().toISOString(),
  }

  const msgId = await writeToMailbox(
    recipientName,
    {
      from: TEAM_LEAD_NAME,
      text: jsonStringify(rejectionResponse),
      timestamp: new Date().toISOString(),
    },
    teamName,
  )

  if (msgId === undefined) {
    logStructuredDeliveryFailure({
      scope: 'local',
      route: 'mailbox',
      target: recipientName,
      errorClass: 'mailbox_write_failed',
      detail: `plan_rejection writeToMailbox failed for requestId=${requestId}`,
    })
    return {
      data: {
        success: false,
        message: `Failed to write the plan rejection to ${recipientName}'s inbox — nothing was sent. Try again.`,
        request_id: requestId,
        errorClass: 'mailbox_write_failed',
      },
    }
  }

  wakeIdleTeammate(appState.tasks, recipientName, teamName)

  return {
    data: {
      success: true,
      message: `Plan rejected for ${recipientName} with feedback: "${feedback}"`,
      request_id: requestId,
    },
  }
}

export const SendMessageTool = buildTool({
  name: SEND_MESSAGE_TOOL_NAME,
  searchHint: 'send messages to agent teammates',
  maxResultSizeChars: 100_000,

  userFacingName() {
    return 'SendMessage'
  },

  get inputSchema(): InputSchema {
    // densable FTl: rg()=UDS_INBOX, xd()=isAgentSwarmsEnabled
    if (feature('UDS_INBOX')) {
      return (
        isAgentSwarmsEnabled()
          ? sendMessageInputSchemaUdsTeams()
          : sendMessageInputSchemaUdsPlain()
      ) as InputSchema
    }
    return (
      isAgentSwarmsEnabled()
        ? sendMessageInputSchemaTeams()
        : sendMessageInputSchemaPlain()
    ) as InputSchema
  },
  shouldDefer: true,

  isEnabled() {
    return true
  },

  isReadOnly(input) {
    return typeof input.message === 'string'
  },

  // densable vMi — coerceInput:(e)=>vMi(e,{applySplit:QTl()})
  coerceInput: input =>
    coerceSendMessageInput(input, {
      applySplit: isSlippedSummarySplitEnabled(),
    }),

  // densable xKg.backfillObservableInput: content/reason/feedback via Bs(…, 50)
  // so telemetry / observable clones never carry the full message body.
  backfillObservableInput(input) {
    if (typeof input.to !== 'string') return

    redactObservableInlineUdsToken(input as { to: string })
    if ('type' in input) return
    // densable bMi: skip observable backfill on a repaired slipped summary
    // (message still empty; type=message would preview the unsplit blob).
    if (getRepairedSlippedSummarySplit(input) !== undefined) return

    if (input.to === '*') {
      input.type = 'broadcast'
      if (typeof input.message === 'string') {
        input.content = truncate(input.message, 50)
      }
    } else if (typeof input.message === 'string') {
      input.type = 'message'
      input.recipient = recipientForDisplay(input.to)
      input.content = truncate(input.message, 50)
    } else if (typeof input.message === 'object' && input.message !== null) {
      const msg = input.message as {
        type?: string
        request_id?: string
        approve?: boolean
        reason?: string
        feedback?: string
      }
      input.type = msg.type
      input.recipient = recipientForDisplay(input.to)
      if (msg.request_id !== undefined) input.request_id = msg.request_id
      if (msg.approve !== undefined) input.approve = msg.approve
      const content = msg.reason ?? msg.feedback
      if (content !== undefined) input.content = truncate(content, 50)
    }
  },

  toAutoClassifierInput(input) {
    const recipient = recipientForDisplay(input.to)
    if (typeof input.message === 'string') {
      return `to ${recipient}: ${input.message}`
    }
    switch (input.message.type) {
      case 'shutdown_request':
        return `shutdown_request to ${recipient}`
      case 'shutdown_response':
        return `shutdown_response ${input.message.approve ? 'approve' : 'reject'} ${input.message.request_id}`
      case 'plan_approval_response':
        return `plan_approval ${input.message.approve ? 'approve' : 'reject'} to ${recipient}`
    }
  },

  async description() {
    return DESCRIPTION
  },

  async prompt() {
    return getPrompt(isAgentSwarmsEnabled())
  },

  mapToolResultToToolResultBlockParam(data, toolUseID) {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result' as const,
      content: [
        {
          type: 'text' as const,
          text: jsonStringify(data),
        },
      ],
    }
  },

  create(deps: ToolDeps) {
    return createSendMessageInstance(deps)
  },

  renderToolUseMessage,
  renderToolResultMessage,
} satisfies ToolDef<InputSchema, SendMessageToolOutput>)

function createSendMessageInstance(deps: ToolDeps) {
  return {
    async checkPermissions(input: Input) {
      // E-H4: Enforce allow_mycelium, isolatePeerMachines, and cross-machine
      // consent across BOTH explicit bridge:/tcp:/uds: addresses AND bare-name
      // peer resolution (so bare names resolving to bridge-session NEVER bypass consent).
      if (feature('UDS_INBOX')) {
        const peerDecision = await evaluatePeerSendPermissions(input, deps, {
          lanPipesEnabled: feature('LAN_PIPES') ? true : false,
        })
        if (peerDecision !== null) {
          return peerDecision
        }
      } else if (
        feature('LAN_PIPES') &&
        parseAddress(input.to).scheme === 'tcp'
      ) {
        if (!isPeerMessagingAllowedByPolicy()) {
          return {
            behavior: 'deny' as const,
            message: PEER_MESSAGING_POLICY_DENIED_MESSAGE,
            decisionReason: {
              type: 'safetyCheck' as const,
              reason:
                'Peer messaging is disabled by organization policy (allow_mycelium)',
              classifierApprovable: false,
            },
          }
        }
        return buildCrossMachineTcpAsk(input, input.to)
      }
      // densable Pjs(mode): auto || (plan && isAutoModeActive) → classifier passthrough
      const mode = deps.permissions().mode
      if (mode === 'auto' || (mode === 'plan' && isAutoModeActive())) {
        return {
          behavior: 'passthrough' as const,
          message: 'Message to another agent requires classifier review.',
        }
      }
      return { behavior: 'allow' as const, updatedInput: input }
    },

    async validateInput(input: Input) {
      // densable 2.1.289: e.to==="*" refuse — broadcast is gone.
      if (input.to === '*') {
        return {
          result: false as const,
          message:
            'broadcast (to: "*") is no longer supported — send a message per recipient',
          errorCode: 9,
        }
      }
      // densable Qei(e.to, e_) — empty to / empty bridge|uds target / ELe.
      const qei = validateSendMessageTo(input.to, LIST_AGENTS_TOOL_NAME)
      if (qei !== undefined) {
        return {
          result: false as const,
          message: qei,
          errorCode: 9,
        }
      }
      const addr = parseAddress(input.to)
      // densable Xen → Jio → VEt on explicit uds targets.
      if (addr.scheme === 'uds') {
        const ownOrFake = refuseOwnOrImpersonatedSocket(
          input.to,
          addr.target,
          deps,
        )
        if (ownOrFake) {
          return {
            result: false as const,
            message: ownOrFake.message,
            errorCode: 9,
          }
        }
      }
      // local tcp: empty-target (official xD has did: not tcp:)
      if (addr.scheme === 'tcp' && addr.target.trim().length === 0) {
        return {
          result: false as const,
          message: 'address target must not be empty',
          errorCode: 9,
        }
      }
      if (addr.scheme === 'uds' && hasInlineUdsToken(input.to)) {
        return {
          result: false as const,
          message:
            'uds addresses must not include inline auth tokens; use the ListAgents address',
          errorCode: 9,
        }
      }
      if (input.to.includes('@')) {
        return {
          result: false as const,
          message:
            'to must be a bare teammate name — there is only one team per session',
          errorCode: 9,
        }
      }

      // densable 2.1.239 k0m: empty string fails before uds/bridge early-return
      // (unless notify_when_idle).
      if (
        typeof input.message === 'string' &&
        input.message.trim().length === 0 &&
        !wantsNotifyWhenIdle(input)
      ) {
        return {
          result: false as const,
          message: 'message must not be empty',
          errorCode: 9,
        }
      }

      // densable: pure notify_when_idle subscribe may omit message (default "").
      // bridge/tcp hard-refuse only for pure notify; message+notify may deliver
      // text and refuse subscribe later (mailbox/uds shape).
      if (feature('UDS_INBOX') && wantsNotifyWhenIdle(input)) {
        const plain = plainMessageText(input.message)
        const pureNotify = plain.trim().length === 0
        if (pureNotify && (addr.scheme === 'bridge' || addr.scheme === 'tcp')) {
          return {
            result: false as const,
            message:
              'notify_when_idle is only supported for Claude sessions on this machine in this release (not teammates, subagents, Remote Control or cloud sessions).',
            errorCode: 9,
          }
        }
        if (pureNotify) {
          // Pure subscribe — summary not required.
          return { result: true as const }
        }
        if (typeof input.message !== 'string') {
          return {
            result: false as const,
            message:
              'structured messages cannot be sent with notify_when_idle — only plain text (or omit message)',
            errorCode: 9,
          }
        }
      }

      if (feature('UDS_INBOX') && parseAddress(input.to).scheme === 'bridge') {
        // Structured-message rejection first — it's the permanent constraint.
        // Showing "not connected" first would make the user reconnect only to
        // hit this error on retry.
        if (typeof input.message !== 'string') {
          return {
            result: false as const,
            message:
              'structured messages cannot be sent cross-session — only plain text',
            errorCode: 9,
          }
        }
        // Official 2.1.326 #334 (`gxi` / `_xi`): refuse sending messages to a
        // session on another machine when this session uses an API key, auth
        // token, profile, or workload identity beside a saved claude.ai login.
        const credMismatchError = checkCrossMachineCredentialIsolation()
        if (credMismatchError) {
          return {
            result: false as const,
            message: credMismatchError,
            errorCode: 9,
          }
        }
        // densable 2.1.238 #27 Aom — live handle OR CLAUDE_CODE_REMOTE with
        // a reply address is OK; only local non-RC without live handle is
        // rc-disconnected. Do not invent Desktop handoff.
        const rcBlock = getRemoteControlSendBlockReason()
        if (rcBlock) {
          const reason = formatRemoteControlSendBlock(rcBlock)
          return {
            result: false as const,
            message:
              rcBlock === 'rc-disconnected'
                ? `${reason} — cannot send to a bridge: target. Reconnect with /remote-control first.`
                : `${reason} — cannot send to a bridge: target.`,
            errorCode: 9,
          }
        }
        return { result: true as const }
      }
      if (
        feature('UDS_INBOX') &&
        parseAddress(input.to).scheme === 'uds' &&
        typeof input.message === 'string'
      ) {
        return { result: true as const }
      }
      if (
        feature('LAN_PIPES') &&
        parseAddress(input.to).scheme === 'tcp' &&
        typeof input.message === 'string'
      ) {
        return { result: true as const }
      }
      if (typeof input.message === 'string') {
        // densable Kwe — protocol frames as text (uds/bridge already returned)
        if (isStructuredProtocolMessage(input.message)) {
          return {
            result: false as const,
            message:
              'message text must not be a teammate protocol frame (permission/mode/plan/shutdown JSON) — to respond to a plan or shutdown request, use the structured object form ({"message": {"type": ...}}); otherwise send plain text',
            errorCode: 9,
          }
        }
        if (isTeammateLifecycleFrame(input.message)) {
          return {
            result: false as const,
            message:
              'message text must not be a teammate lifecycle/task frame (idle/terminated/task/shutdown JSON) — send plain text instead',
            errorCode: 9,
          }
        }
        return { result: true as const }
      }

      if (!isAgentSwarmsEnabled()) {
        return {
          result: false as const,
          message:
            'Structured team-protocol messages are only available with agent teams enabled.',
          errorCode: 9,
        }
      }

      if (feature('UDS_INBOX') && parseAddress(input.to).scheme !== 'other') {
        return {
          result: false as const,
          message:
            'structured messages cannot be sent cross-session — only plain text',
          errorCode: 9,
        }
      }

      if (
        input.message.type === 'shutdown_response' &&
        input.to !== TEAM_LEAD_NAME
      ) {
        return {
          result: false as const,
          message: `shutdown_response must be sent to "${TEAM_LEAD_NAME}"`,
          errorCode: 9,
        }
      }

      if (
        input.message.type === 'shutdown_response' &&
        input.message.approve &&
        input.message.reason !== undefined
      ) {
        return {
          result: false as const,
          message:
            'reason is only delivered on rejections (approve: false) — approvals are sent as a silent confirmation with no reason text; omit reason or reject instead',
          errorCode: 9,
        }
      }

      if (
        input.message.type === 'shutdown_response' &&
        !input.message.approve &&
        (!input.message.reason || input.message.reason.trim().length === 0)
      ) {
        return {
          result: false as const,
          message: 'reason is required when rejecting a shutdown request',
          errorCode: 9,
        }
      }

      return { result: true as const }
    },

    async call(input: Input, callCtx: ToolCallContext) {
      let cachedContext: ToolUseContext | undefined
      const getContext = (): ToolUseContext => {
        if (cachedContext === undefined) {
          cachedContext = resolveToolUseContext(deps, callCtx)
        }
        return cachedContext
      }
      const canUseTool = callCtx.canUseTool ?? createDefaultCanUseTool()
      const assistantMessage = callCtx.parentMessage as Parameters<
        NonNullable<Tool['call']>
      >[3]

      // Call entry: refuse when sender is an observer task.
      // Covers all routes (UDS/bridge/TCP/mailbox/broadcast/local_agent).
      if (deps.agentId && isObserverTaskId(deps.agentId)) {
        return {
          data: {
            success: false,
            message:
              'Observers report via ObserverReport, not SendMessage. SendMessage is not available from an observer.',
          },
        }
      }

      let notifyIdle = false
      if (feature('UDS_INBOX')) {
        notifyIdle = wantsNotifyWhenIdle(input)
      }
      const plainText = typeof input.message === 'string' ? input.message : null
      const pureIdleSubscribe =
        notifyIdle && (plainText === null || plainText.trim().length === 0)

      if (typeof input.message === 'string' || pureIdleSubscribe) {
        const addr = parseAddress(input.to)
        if (addr.scheme === 'uds' && hasInlineUdsToken(input.to)) {
          return {
            data: {
              success: false,
              message:
                'uds addresses must not include inline auth tokens; use the ListAgents address',
            },
          }
        }
      }

      // densable U2f / VRi — notify_when_idle gates before other delivery.
      if (notifyIdle) {
        const addr = parseAddress(input.to)
        // Pure notify on bridge/tcp: hard refuse (no subscribe invent).
        // Message+notify: fall through so text can deliver; append refuse note.
        if (
          pureIdleSubscribe &&
          (addr.scheme === 'bridge' || addr.scheme === 'tcp')
        ) {
          /* eslint-disable @typescript-eslint/no-require-imports */
          const idle =
            require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
          /* eslint-enable @typescript-eslint/no-require-imports */
          return {
            data: {
              success: false,
              message: idle.NOTIFY_WHEN_IDLE_THIS_MACHINE_ONLY,
              errorClass: 'not_reachable',
            },
          }
        }
        if (
          isNotifyWhenIdlePrincipalRefused(deps) &&
          pureIdleSubscribe &&
          addr.scheme !== 'uds'
        ) {
          /* eslint-disable @typescript-eslint/no-require-imports */
          const idle =
            require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
          /* eslint-enable @typescript-eslint/no-require-imports */
          return {
            data: {
              success: false,
              message: idle.NOTIFY_WHEN_IDLE_MAIN_ONLY,
              errorClass: 'permission_denied',
            },
          }
        }
        if (
          pureIdleSubscribe &&
          (addr.scheme === 'uds' ||
            (addr.scheme === 'other' &&
              input.to !== '*' &&
              input.to !== MAIN_RECIPIENT))
        ) {
          const policyRefuse = refuseIfPeerMessagingPolicyDenied(
            'local',
            addr.scheme === 'uds' ? 'uds' : 'peer-discovery',
            recipientForDisplay(input.to),
            'allow_mycelium policy denied peer idle subscribe',
          )
          if (policyRefuse) return policyRefuse
        }
        // Pure subscribe on explicit uds: — GTl first (QRw/eIw/R0m vs genuine subscribe).
        if (pureIdleSubscribe && addr.scheme === 'uds') {
          const gated = applyUdsBlankMessageGate(
            input,
            typeof input.message === 'string' ? input.message : '',
            deps,
            callCtx.toolUseId,
            assistantMessage,
          )
          if (gated !== undefined) return gated
          const sub = await maybeSubscribePeerIdle({
            to: input.to,
            socketPath: addr.target,
            displayLabel: recipientForDisplay(input.to),
            context: deps,
          })
          return {
            data: {
              success: sub.ok,
              message: sub.modelLine,
              ...(sub.errorClass ? { errorClass: sub.errorClass } : {}),
              ...(sub.degradedClass
                ? { degradedClass: sub.degradedClass }
                : {}),
            },
          }
        }
        // C1 — bare-name pure notify: resolve+subscribe only (no empty send).
        if (
          pureIdleSubscribe &&
          addr.scheme === 'other' &&
          input.to !== '*' &&
          input.to !== MAIN_RECIPIENT
        ) {
          /* eslint-disable @typescript-eslint/no-require-imports */
          const udsClient =
            require('src/utils/udsClient.js') as typeof import('src/utils/udsClient.js')
          const bridgePeers =
            require('src/bridge/peerSessions.js') as typeof import('src/bridge/peerSessions.js')
          const idle =
            require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
          /* eslint-enable @typescript-eslint/no-require-imports */
          const [udsPeers, bridgeList, allLive] = await Promise.all([
            udsClient.listPeers(),
            isIsolatePeerMachinesEnabled()
              ? Promise.resolve([])
              : bridgePeers.listBridgePeers(),
            udsClient.listAllLiveSessions(),
          ])
          const candidates = buildPeerCandidates({
            udsPeers,
            bridgePeers: bridgeList,
          })
          const pins = deps.getAppState().sendMessagePins ?? {}
          const resolved = resolvePeerByName({
            to: input.to,
            pins,
            candidates,
            localClaimed: localClaimedRemoteBodies(allLive),
          })
          if (resolved.kind === 'refused') {
            return { data: { success: false, message: resolved.message } }
          }
          if (resolved.kind === 'ambiguous') {
            const prefixDee = buildOwnNameAmbiguousOutcome(
              input.to,
              input.message,
              {
                matchedBy: resolved.matchedBy,
                pinnedIdentityClaimedLocally:
                  resolved.pinnedIdentityClaimedLocally,
              },
              deps,
            )
            if (prefixDee.kind === 'dee') {
              return { data: prefixDee.data }
            }
            const qen =
              typeof input.message === 'string'
                ? classifyOwnNameTarget(input.to)
                : 'no'
            let message = formatAmbiguousMessage(
              input.to,
              resolved.candidates,
              {
                pinnedIdentityClaimedLocally:
                  resolved.pinnedIdentityClaimedLocally,
              },
            )
            if (qen !== 'no') {
              message += formatOwnNameAlsoNote(
                input.to,
                callerIsSubagentForSend(deps),
              )
            }
            return {
              data: {
                success: false,
                message,
              },
            }
          }
          if (resolved.kind === 'ok') {
            const cand = resolved.candidate
            if (cand.kind === 'bridge-session') {
              return {
                data: {
                  success: false,
                  message: idle.NOTIFY_WHEN_IDLE_THIS_MACHINE_ONLY,
                  errorClass: 'not_reachable',
                },
              }
            }
            const gated = applyUdsBlankMessageGate(
              input,
              typeof input.message === 'string' ? input.message : '',
              deps,
              callCtx.toolUseId,
              assistantMessage,
            )
            if (gated !== undefined) return gated
            const sub = await maybeSubscribePeerIdle({
              to: cand.name,
              socketPath: cand.id,
              displayLabel: cand.name,
              context: deps,
            })
            return {
              data: {
                success: sub.ok,
                message: sub.modelLine,
                ...(sub.errorClass ? { errorClass: sub.errorClass } : {}),
                ...(sub.degradedClass
                  ? { degradedClass: sub.degradedClass }
                  : {}),
              },
            }
          }
          if (resolved.kind === 'not-found') {
            const miss = buildOwnNameMissOutcome(
              input.to,
              input.message,
              {
                closest: findClosestPeerCandidates(input.to, candidates),
                searchTruncated: resolved.searchTruncated,
              },
              deps,
            )
            if (miss.kind === 'dee') {
              return { data: miss.data }
            }
          }
          return {
            data: {
              success: false,
              message: idle.NOTIFY_WHEN_IDLE_THIS_MACHINE_ONLY,
              errorClass: 'not_reachable',
            },
          }
        }
      }

      if (
        feature('UDS_INBOX') &&
        typeof input.message === 'string' &&
        input.message.trim().length > 0
      ) {
        const addr = parseAddress(input.to)
        // Explicit uds:/bridge:/tcp: schemes only here.
        // densable gIn bare-name / name [ref] peer resolve runs AFTER local_agent.
        if (addr.scheme === 'bridge') {
          if (!isPeerMessagingAllowedByPolicy()) {
            logStructuredDeliveryFailure({
              scope: 'cross-host',
              route: 'bridge',
              target: input.to,
              errorClass: 'policy_denied',
              detail: 'allow_mycelium policy denied explicit bridge send',
            })
            return {
              data: {
                success: false,
                message: PEER_MESSAGING_POLICY_DENIED_MESSAGE,
                errorClass: 'policy_denied',
              },
            }
          }
          if (
            isIsolatePeerMachinesEnabled() &&
            !hasBridgeConsentForTarget(input, addr.target)
          ) {
            logStructuredDeliveryFailure({
              scope: 'cross-host',
              route: 'bridge',
              target: input.to,
              errorClass: 'isolate_peer_machines',
              detail:
                'explicit bridge send lacked isolatePeerMachines consent pin',
            })
            return {
              data: {
                success: false,
                message: ISOLATE_PEER_MACHINES_CONSENT_REQUIRED_MESSAGE,
                errorClass: 'isolate_peer_machines',
              },
            }
          }
          // densable H9b/P9b — cloud session cannot reach elevated RC.
          if (isRemoteControlPeerUnreachableFromHere()) {
            return {
              data: {
                success: false,
                message: formatUnreachableElevatedRefusal(input.to),
              },
            }
          }
          // densable g0m — before posting through Anthropic servers.
          if (!isCrossMachineMessagingAvailable()) {
            return {
              data: {
                success: false,
                message: CROSS_MACHINE_MESSAGING_UNAVAILABLE,
              },
            }
          }
          // Official 2.1.326 #334: refuse cross-machine send when this session
          // authenticates via an alternate credential beside a saved claude.ai login.
          const credIsolationErr = checkCrossMachineCredentialIsolation()
          if (credIsolationErr) {
            return {
              data: {
                success: false,
                message: credIsolationErr,
              },
            }
          }
          // densable 2.1.238 #27 — re-check Aom after permission wait.
          const rcBlock = getRemoteControlSendBlockReason()
          if (rcBlock) {
            return {
              data: {
                success: false,
                message:
                  rcBlock === 'rc-disconnected'
                    ? `Remote Control disconnected before send — cannot deliver to ${input.to}`
                    : `${formatRemoteControlSendBlock(rcBlock)} — cannot deliver to ${input.to}`,
              },
            }
          }
          /* eslint-disable @typescript-eslint/no-require-imports */
          const { formatInterClaudeSendFailure, postInterClaudeMessage } =
            require('src/bridge/peerSessions.js') as typeof import('src/bridge/peerSessions.js')
          const { permissionModeClassOf, shouldHonorPeerFromMode } =
            require('src/utils/crossSessionInbound.js') as typeof import('src/utils/crossSessionInbound.js')
          /* eslint-enable @typescript-eslint/no-require-imports */
          const perm = deps.permissions()
          const senderModeClass = permissionModeClassOf({
            mode: perm.mode,
            isBypassPermissionsModeAvailable:
              perm.isBypassPermissionsModeAvailable,
          })
          const fromMode = shouldHonorPeerFromMode()
            ? senderModeClass
            : undefined
          const inboundHopChain = resolveForwardedPeerHopChain(
            deps.messages(),
            false,
          )
          const result = await postInterClaudeMessage(
            addr.target,
            input.message,
            {
              ...(fromMode !== undefined ? { fromMode } : {}),
              ...(inboundHopChain !== undefined ? { inboundHopChain } : {}),
              ...(deps.hookCaller !== undefined
                ? { fromPlugin: deps.hookCaller }
                : {}),
            },
          )
          const preview = input.summary || truncate(input.message, 50)
          // densable NKp only fires on bare-name / name [ref] resolve success
          // (displayName). Explicit bridge:/uds: scheme paths do NOT pin —
          // address-string keys would pollute sendMessagePins and never match
          // ListAgents names (SEA: only two NKp call sites, both p.displayName).
          if (!result.ok) {
            logStructuredDeliveryFailure({
              scope: 'cross-host',
              route: 'bridge',
              target: input.to,
              errorClass: 'cross_host_bridge_failed',
              detail: result.error ?? 'unknown bridge error',
            })
            if (!result.mayHaveArrived) {
              notifyBridgePeerMessageDropped(
                input.to,
                result.error ?? '',
                'bridge',
              )
            }
            return {
              data: {
                success: false,
                message: formatInterClaudeSendFailure(input.to, result),
                errorClass: 'cross_host_bridge_failed',
              },
            }
          }
          let message = `”${preview}” → ${input.to}`
          if (senderModeClass === 'bypass' && addr.target.startsWith('cse_')) {
            message = appendBypassCloudHoldWarning(message, input.to)
          }
          // I7 — message+notify on bridge: deliver text, refuse subscribe.
          if (notifyIdle) {
            /* eslint-disable @typescript-eslint/no-require-imports */
            const idle =
              require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
            /* eslint-enable @typescript-eslint/no-require-imports */
            message = `${message}\nNothing was subscribed either: ${idle.NOTIFY_WHEN_IDLE_THIS_MACHINE_ONLY}`
          }
          return {
            data: {
              success: true,
              message,
            },
          }
        }
        if (addr.scheme === 'uds') {
          if (!isPeerMessagingAllowedByPolicy()) {
            logStructuredDeliveryFailure({
              scope: 'local',
              route: 'uds',
              target: recipientForDisplay(input.to),
              errorClass: 'policy_denied',
              detail: 'allow_mycelium policy denied explicit UDS send',
            })
            return {
              data: {
                success: false,
                message: PEER_MESSAGING_POLICY_DENIED_MESSAGE,
                errorClass: 'policy_denied',
              },
            }
          }
          if (typeof input.message === 'string') {
            const gated = applyUdsBlankMessageGate(
              input,
              input.message,
              deps,
              callCtx.toolUseId,
              assistantMessage,
            )
            if (gated !== undefined) return gated
          }
          const ownOrFake = refuseOwnOrImpersonatedSocket(
            input.to,
            addr.target,
            deps,
          )
          if (ownOrFake) {
            return {
              data: {
                success: false,
                message: ownOrFake.message,
                display: ownOrFake.display,
                ...(ownOrFake.kind === 'impersonation'
                  ? { degradedClass: ownOrFake.degradedClass }
                  : {}),
              },
            }
          }
          const recipient = recipientForDisplay(input.to)
          /* eslint-disable @typescript-eslint/no-require-imports */
          const { sendToUdsSocket } =
            require('src/utils/udsClient.js') as typeof import('src/utils/udsClient.js')
          const { permissionModeClassOf, shouldHonorPeerFromMode } =
            require('src/utils/crossSessionInbound.js') as typeof import('src/utils/crossSessionInbound.js')
          /* eslint-enable @typescript-eslint/no-require-imports */
          try {
            // densable Wei: stamp fromMode only when harbor_kite_mode_emit is on.
            const perm = deps.permissions()
            const fromMode = shouldHonorPeerFromMode()
              ? permissionModeClassOf({
                  mode: perm.mode,
                  isBypassPermissionsModeAvailable:
                    perm.isBypassPermissionsModeAvailable,
                })
              : undefined
            const inboundHopChain = resolveForwardedPeerHopChain(
              deps.messages(),
              true,
            )
            await sendToUdsSocket(addr.target, input.message, {
              ...(fromMode !== undefined ? { fromMode } : {}),
              ...(inboundHopChain !== undefined ? { inboundHopChain } : {}),
              ...(deps.hookCaller !== undefined
                ? { fromPlugin: deps.hookCaller }
                : {}),
            })
            const preview = input.summary || truncate(input.message, 50)
            // densable: no NKp on explicit uds: scheme (see bridge branch above).
            // Idle subscribe only after message delivery succeeds.
            if (notifyIdle) {
              if (isNotifyWhenIdlePrincipalRefused(deps)) {
                /* eslint-disable @typescript-eslint/no-require-imports */
                const idle =
                  require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
                /* eslint-enable @typescript-eslint/no-require-imports */
                return {
                  data: {
                    success: true,
                    message: `”${preview}” → ${recipient}\nNothing was subscribed either: ${idle.NOTIFY_WHEN_IDLE_MAIN_ONLY}`,
                  },
                }
              }
              const sub = await maybeSubscribePeerIdle({
                to: input.to,
                socketPath: addr.target,
                displayLabel: recipient,
                fromMode,
                context: deps,
              })
              return {
                data: {
                  success: true,
                  message: `”${preview}” → ${recipient}\n${sub.modelLine}`,
                  ...(sub.errorClass ? { errorClass: sub.errorClass } : {}),
                  ...(sub.degradedClass
                    ? { degradedClass: sub.degradedClass }
                    : {}),
                },
              }
            }
            let delivered = `”${preview}” → ${recipient}`
            if (
              isNotifyWhenIdleStrippedByHandler(
                input,
                assistantMessage,
                callCtx.toolUseId,
              )
            ) {
              delivered = appendHandlerStrippedIdleNote(delivered)
            }
            return {
              data: {
                success: true,
                message: delivered,
              },
            }
          } catch (e) {
            // densable yZt → too_large / message_too_large (tFd text already in message)
            notifyBridgePeerMessageDropped(recipient, e, 'socket')
            /* eslint-disable @typescript-eslint/no-require-imports */
            const idle =
              require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
            const { isUdsOutboundPacedError } =
              require('src/utils/udsOutboundPacer.js') as typeof import('src/utils/udsOutboundPacer.js')
            /* eslint-enable @typescript-eslint/no-require-imports */
            const udsErrorClass = isUdsMessageTooLargeError(e)
              ? 'message_too_large'
              : isUdsOutboundPacedError(e)
                ? e.errorClass
                : 'local_uds_delivery_failed'
            logStructuredDeliveryFailure({
              scope: 'local',
              route: 'uds',
              target: recipient,
              errorClass: udsErrorClass,
              detail: errorMessage(e),
            })
            return {
              data: {
                success: false,
                message: `Failed to send to ${recipient}: ${errorMessage(e)}${
                  notifyIdle
                    ? `\nNothing was subscribed either (when a message rides along, the idle subscription is only made after that message is delivered).${idle.NOTIFY_WHEN_IDLE_NOT_DELIVERED_RETRY}`
                    : ''
                }`,
                errorClass: udsErrorClass,
              },
            }
          }
        }
        if (addr.scheme === 'tcp' && feature('LAN_PIPES')) {
          if (!isPeerMessagingAllowedByPolicy()) {
            logStructuredDeliveryFailure({
              scope: 'cross-host',
              route: 'tcp',
              target: input.to,
              errorClass: 'policy_denied',
              detail: 'allow_mycelium policy denied TCP LAN send',
            })
            return {
              data: {
                success: false,
                message: PEER_MESSAGING_POLICY_DENIED_MESSAGE,
                errorClass: 'policy_denied',
              },
            }
          }
          if (
            isIsolatePeerMachinesEnabled() &&
            !hasBridgeConsentForTarget(input, `tcp:${addr.target}`)
          ) {
            logStructuredDeliveryFailure({
              scope: 'cross-host',
              route: 'tcp',
              target: input.to,
              errorClass: 'isolate_peer_machines',
              detail: 'TCP LAN send lacked isolatePeerMachines consent pin',
            })
            return {
              data: {
                success: false,
                message: ISOLATE_PEER_MACHINES_CONSENT_REQUIRED_MESSAGE,
                errorClass: 'isolate_peer_machines',
              },
            }
          }
          const { parseTcpTarget } =
            require('src/utils/peerAddress.js') as typeof import('src/utils/peerAddress.js')
          const { PipeClient } =
            require('src/utils/pipeTransport.js') as typeof import('src/utils/pipeTransport.js')
          const ep = parseTcpTarget(addr.target)
          if (!ep) {
            return {
              data: {
                success: false,
                message: `Invalid TCP target format: ${addr.target}. Expected host:port`,
                errorClass: 'cross_host_tcp_invalid_target',
              },
            }
          }
          // LAN TCP requires shared-secret handshake (pipeTransport auth).
          // Resolve token from LanBeacon via normalizeLanHost + pipeName when
          // known — same discovery surface as /attach / usePipeIpc. Do not
          // invent ad-hoc tcp:host:port#token syntax (not densable gold).
          // Threat model: token is also on the UDP beacon (plaintext); see
          // docs/features/pipes-and-lan.md — trusted LAN only.
          let authToken: string | undefined
          try {
            const { getLanBeacon, resolveLanPeerAuthToken } =
              require('src/utils/lanBeacon.js') as typeof import('src/utils/lanBeacon.js')
            const beacon = getLanBeacon()
            if (beacon) {
              authToken = resolveLanPeerAuthToken(beacon.getPeers().values(), {
                host: ep.host,
                port: ep.port,
              })
            }
          } catch (beaconErr) {
            // beacon optional at tool-load; resolve fails closed below
            logStructuredDeliveryFailure({
              scope: 'cross-host',
              route: 'tcp',
              target: input.to,
              errorClass: 'cross_host_tcp_beacon_failed',
              detail: errorMessage(beaconErr),
            })
          }
          if (!authToken) {
            logStructuredDeliveryFailure({
              scope: 'cross-host',
              route: 'tcp',
              target: `${ep.host}:${ep.port}`,
              errorClass: 'cross_host_tcp_unauthenticated',
              detail: 'no LAN peer advertised an auth token for this endpoint',
            })
            return {
              data: {
                success: false,
                message: `Cannot send via TCP to ${ep.host}:${ep.port}: no LAN peer advertised an auth token for this endpoint (discover via /pipes or wait for beacon, then /attach). Host is matched case-insensitively with localhost↔127.0.0.1; hostname field also accepted.`,
                errorClass: 'cross_host_tcp_unauthenticated',
              },
            }
          }
          try {
            const client = new PipeClient(
              input.to,
              `send-${process.pid}`,
              ep,
              authToken,
            )
            await client.connect(5000)
            client.send({ type: 'chat', data: input.message })
            client.disconnect()
            const preview = input.summary || truncate(input.message, 50)
            let message = `”${preview}” → ${input.to} (TCP ${ep.host}:${ep.port})`
            // I7 — message+notify on tcp: deliver text, refuse subscribe.
            if (notifyIdle) {
              /* eslint-disable @typescript-eslint/no-require-imports */
              const idle =
                require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
              /* eslint-enable @typescript-eslint/no-require-imports */
              message = `${message}\nNothing was subscribed either: ${idle.NOTIFY_WHEN_IDLE_THIS_MACHINE_ONLY}`
            }
            return {
              data: {
                success: true,
                message,
              },
            }
          } catch (e) {
            logStructuredDeliveryFailure({
              scope: 'cross-host',
              route: 'tcp',
              target: input.to,
              errorClass: 'cross_host_tcp_failed',
              detail: errorMessage(e),
            })
            return {
              data: {
                success: false,
                message: `Failed to send via TCP to ${input.to}: ${errorMessage(e)}`,
                errorClass: 'cross_host_tcp_failed',
              },
            }
          }
        }
      }

      // densable Hco: e===D6 → kind:"main" before agentNameRegistry / mailbox.
      // Subagent → main: IT({mode:"prompt", agentId:mi(), origin:peer, …}).
      // Main → main: refuse (you already are the main conversation).
      if (typeof input.message === 'string' && input.to === MAIN_RECIPIENT) {
        if (!deps.agentId) {
          return {
            data: {
              success: false,
              message: `You are the main conversation — "${MAIN_RECIPIENT}" addresses you. Send to a named agent instead.`,
            },
          }
        }
        const { origin: sendOrigin, body: sendBody } =
          resolveSendMessageOriginAndBody(getContext(), input.message)
        enqueuePendingNotification({
          mode: 'prompt',
          value: sendBody,
          priority: 'next',
          isMeta: true,
          skipSlashCommands: true,
          skipAttachments: true,
          origin: sendOrigin as never,
          agentId: getMainThreadAgentId(),
        })
        return {
          data: {
            success: true,
            message: "Message queued for the main conversation's next turn.",
          },
        }
      }

      // Official 2.1.331 @349705500: non-teammate background subagents
      // (`local_agent`) must not send structured team-protocol frames.
      if (typeof input.message !== 'string' && deps.agentId) {
        const senderTask = deps.tasks()[deps.agentId]
        if (
          isLocalAgentTask(senderTask) ||
          getAgentContext()?.agentType !== 'teammate'
        ) {
          return {
            data: {
              success: false,
              message:
                'Structured team-protocol messages (shutdown/plan responses and requests) are acts of the session itself and cannot be sent by a background subagent. Send a plain text message instead.',
              errorClass: 'not_reachable',
            },
          }
        }
      }

      // Broadcast (to: "*") is no longer supported.
      if (input.to === '*') {
        return {
          data: {
            success: false,
            message:
              'broadcast (to: "*") is no longer supported — send a message per recipient',
            errorClass: 'not_reachable',
          },
        }
      }

      // Route to in-process subagent by name or raw agentId before falling
      // through to ambient-team resolution. Stopped agents are auto-resumed.
      // Also covers plan_approval_response when the model targets a local
      // subagent id (createAgentId) — must not hit team-lead mailbox gate.
      // (Observer sender gate is at call() entry — covers UDS/mailbox/etc.)
      {
        let localText: string | null = null
        if (typeof input.message === 'string') {
          localText = input.message
        } else if (input.message.type === 'plan_approval_response') {
          // E-M2: Check team-lead authorization BEFORE routing plan_approval_response
          // to tryDeliverToLocalAgent so teammates cannot spoof [Plan Approved]/[Plan Rejected].
          const appStateForPlan = deps.getAppState()
          const callerIsTeamLead = isTeamLead(appStateForPlan.teamContext)
          const callerIsNonLead =
            isTeammate() ||
            getAgentContext()?.agentType === 'teammate' ||
            deps.agentId !== undefined ||
            (appStateForPlan.teamContext !== undefined && !callerIsTeamLead)
          if (callerIsNonLead && !callerIsTeamLead) {
            throw new Error(
              input.message.approve
                ? 'Only the team lead can approve plans. Teammates cannot approve their own or other plans.'
                : 'Only the team lead can reject plans. Teammates cannot reject their own or other plans.',
            )
          }
          // Gold: local_agent gets Ejr text only. Mailbox tQg still inherits
          // leader mode (handlePlanApproval) — do not stamp selectedAgent here.
          localText = formatPlanApprovalForLocalAgent(
            Boolean(input.message.approve),
            input.message.request_id,
            input.message.feedback,
          )
        }
        if (localText !== null) {
          const local = await tryDeliverToLocalAgent(
            input.to,
            localText,
            getContext(),
            canUseTool,
            assistantMessage,
          )
          if (local) return local
        }
      }

      // Official 2.1.331 @349587500 & @349722973: resolve active session
      // teammates BEFORE falling through to UDS/bridge peer resolution so
      // plain-text SendMessage to teammates works when UDS_INBOX is enabled.
      if (
        feature('UDS_INBOX') &&
        typeof input.message === 'string' &&
        input.message.trim().length > 0 &&
        input.to !== '*' &&
        input.to !== MAIN_RECIPIENT &&
        parseAddress(input.to).scheme === 'other'
      ) {
        const appStateNow = deps.getAppState()
        // Official 2.1.334 (#258): a running workflow agent takes no messages
        // and must not be resumed or mailed outside its workflow.
        if (findRunningWorkflowAgent(input.to, appStateNow.tasks)) {
          return {
            data: {
              success: false,
              message: `Agent ${input.to} is still running in a workflow and takes no messages. TaskStop with its ID, from the main conversation, stops it.`,
            },
          }
        }
        const teamName = getTeamName(appStateNow.teamContext)
        const teamFile = teamName ? await readTeamFileAsync(teamName) : null

        const bareMailboxTarget = resolveTeammateByBareName({
          to: input.to,
          teamName,
          teamContextTeammates: appStateNow.teamContext?.teammates,
          teamFileMembers: teamFile?.members,
          teamLeadName: TEAM_LEAD_NAME,
        })
        if (bareMailboxTarget !== null) {
          const delivered = await handleMessage(
            bareMailboxTarget.recipientName,
            input.message,
            input.summary,
            getContext(),
          )
          if (notifyIdle) {
            /* eslint-disable @typescript-eslint/no-require-imports */
            const idle =
              require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
            /* eslint-enable @typescript-eslint/no-require-imports */
            return {
              data: {
                ...delivered.data,
                message: `${delivered.data.message}\nNothing was subscribed either: ${idle.NOTIFY_WHEN_IDLE_THIS_MACHINE_ONLY}`,
              },
            }
          }
          return delivered
        }

        if (!isPeerMessagingAllowedByPolicy()) {
          logStructuredDeliveryFailure({
            scope: 'cross-host',
            route: 'peer-discovery',
            target: input.to,
            errorClass: 'policy_denied',
            detail: 'allow_mycelium policy denied bare-name peer send',
          })
          return {
            data: {
              success: false,
              message: PEER_MESSAGING_POLICY_DENIED_MESSAGE,
              errorClass: 'policy_denied',
            },
          }
        }

        /* eslint-disable @typescript-eslint/no-require-imports */
        const udsClient =
          require('src/utils/udsClient.js') as typeof import('src/utils/udsClient.js')
        const bridgePeers =
          require('src/bridge/peerSessions.js') as typeof import('src/bridge/peerSessions.js')
        const cloudPeers =
          require('src/utils/teleport/cloudPeerSessions.js') as typeof import('src/utils/teleport/cloudPeerSessions.js')
        const { appendSearchTruncatedSuccessSuffix } =
          require('src/utils/sessionListIncompleteCopy.js') as typeof import('src/utils/sessionListIncompleteCopy.js')
        /* eslint-enable @typescript-eslint/no-require-imports */
        const accountStatus = { failed: false, truncated: false }
        const isolateRemotePeers =
          isIsolatePeerMachinesEnabled() &&
          getBridgeConsentPin(input) === undefined
        const [udsPeers, bridgeList, accountBridge, cloudList, allLive] =
          await Promise.all([
            udsClient.listPeers().catch(err => {
              logStructuredDeliveryFailure({
                scope: 'local',
                route: 'peer-discovery',
                target: input.to,
                errorClass: 'local_uds_discovery_failed',
                detail: errorMessage(err),
              })
              return []
            }),
            isolateRemotePeers
              ? Promise.resolve([])
              : bridgePeers.listBridgePeers().catch(err => {
                  logStructuredDeliveryFailure({
                    scope: 'cross-host',
                    route: 'peer-discovery',
                    target: input.to,
                    errorClass: 'cross_host_bridge_discovery_failed',
                    detail: errorMessage(err),
                  })
                  return []
                }),
            isolateRemotePeers
              ? Promise.resolve([])
              : bridgePeers.listBridgePeerSessions(accountStatus).catch(err => {
                  accountStatus.failed = true
                  logStructuredDeliveryFailure({
                    scope: 'cross-host',
                    route: 'peer-discovery',
                    target: input.to,
                    errorClass: 'cross_host_account_bridge_discovery_failed',
                    detail: errorMessage(err),
                  })
                  return []
                }),
            isolateRemotePeers
              ? Promise.resolve({ sessions: [], truncated: false })
              : cloudPeers.listCloudPeerSessions().catch(err => {
                  logStructuredDeliveryFailure({
                    scope: 'cross-host',
                    route: 'peer-discovery',
                    target: input.to,
                    errorClass: 'cross_host_cloud_discovery_failed',
                    detail: errorMessage(err),
                  })
                  return { sessions: [], truncated: false }
                }),
            udsClient.listAllLiveSessions().catch(err => {
              logStructuredDeliveryFailure({
                scope: 'local',
                route: 'peer-discovery',
                target: input.to,
                errorClass: 'local_live_sessions_failed',
                detail: errorMessage(err),
              })
              return []
            }),
          ])
        // densable Mhf / g(): searchTruncated = cloud.truncated || bridge.truncated
        const searchTruncated =
          cloudList.truncated === true || accountStatus.truncated === true
        const seenTeammates = new Set<string>()
        const listingUniqueness: Array<{ kind: string; id: string }> = []
        for (const id of Object.keys(
          appStateNow.teamContext?.teammates ?? {},
        )) {
          seenTeammates.add(id)
          listingUniqueness.push({ kind: 'teammate', id })
        }
        for (const member of teamFile?.members ?? []) {
          if (seenTeammates.has(member.agentId)) continue
          seenTeammates.add(member.agentId)
          listingUniqueness.push({ kind: 'teammate', id: member.agentId })
        }
        for (const [name, id] of appStateNow.agentNameRegistry ?? []) {
          if (name) listingUniqueness.push({ kind: 'subagent', id })
        }
        for (const row of cloudList.sessions) {
          listingUniqueness.push({ kind: 'cloud-session', id: row.id })
        }
        const candidates = buildPeerCandidates({
          udsPeers,
          bridgePeers: bridgeList,
          accountBridgePeers: accountBridge,
          listingUniqueness,
        })
        const pins = deps.getAppState().sendMessagePins ?? {}
        const resolved = resolvePeerByName({
          to: input.to,
          pins,
          candidates,
          localClaimed: localClaimedRemoteBodies(allLive),
          searchTruncated,
        })
        if (resolved.kind === 'refused') {
          return { data: { success: false, message: resolved.message } }
        }
        if (resolved.kind === 'ambiguous') {
          const prefixDee = buildOwnNameAmbiguousOutcome(
            input.to,
            input.message,
            {
              matchedBy: resolved.matchedBy,
              searchTruncated: resolved.searchTruncated,
              pinnedIdentityClaimedLocally:
                resolved.pinnedIdentityClaimedLocally,
            },
            deps,
          )
          if (prefixDee.kind === 'dee') {
            return { data: prefixDee.data }
          }
          const qen =
            typeof input.message === 'string'
              ? classifyOwnNameTarget(input.to)
              : 'no'
          let message = formatAmbiguousMessage(input.to, resolved.candidates, {
            pinnedIdentityClaimedLocally: resolved.pinnedIdentityClaimedLocally,
            searchTruncated: resolved.searchTruncated,
          })
          if (qen !== 'no') {
            message += formatOwnNameAlsoNote(
              input.to,
              callerIsSubagentForSend(deps),
            )
          }
          return {
            data: {
              success: false,
              message,
            },
          }
        }
        if (resolved.kind === 'ok') {
          const cand = resolved.candidate
          const preview = input.summary || truncate(input.message, 50)
          if (cand.kind === 'bridge-session') {
            // E-H4: NEVER dispatch a bare-name resolved bridge-session without
            // an explicit cross-machine consent pin from checkPermissions (blocks
            // bare-name consent bypass and TOCTOU peer swaps).
            if (!hasBridgeConsentForTarget(input, cand.id)) {
              const isolated = isIsolatePeerMachinesEnabled()
              const errCls = isolated
                ? 'isolate_peer_machines'
                : 'cross_machine_consent_required'
              logStructuredDeliveryFailure({
                scope: 'cross-host',
                route: 'bridge',
                target: cand.name,
                errorClass: errCls,
                detail: `bare-name resolution to bridge-session ${cand.id} lacked consent pin`,
              })
              return {
                data: {
                  success: false,
                  message: isolated
                    ? ISOLATE_PEER_MACHINES_CONSENT_REQUIRED_MESSAGE
                    : CROSS_MACHINE_BRIDGE_CONSENT_REQUIRED_MESSAGE,
                  errorClass: errCls,
                },
              }
            }
            // densable H9b/P9b — via remote-control from a cloud session.
            if (isRemoteControlPeerUnreachableFromHere()) {
              return {
                data: {
                  success: false,
                  message: formatUnreachableElevatedRefusal(cand.name),
                },
              }
            }
            // densable g0m — official also gates resolved cloud-session here.
            if (!isCrossMachineMessagingAvailable()) {
              return {
                data: {
                  success: false,
                  message: CROSS_MACHINE_MESSAGING_UNAVAILABLE,
                },
              }
            }
            // Official 2.1.326 #334: refuse cross-machine send when this session
            // uses an API key, token, profile, or workload identity beside a
            // saved claude.ai login.
            const credIsolationErr = checkCrossMachineCredentialIsolation()
            if (credIsolationErr) {
              return {
                data: {
                  success: false,
                  message: credIsolationErr,
                },
              }
            }
            const rcBlock = getRemoteControlSendBlockReason()
            if (rcBlock) {
              return {
                data: {
                  success: false,
                  message:
                    rcBlock === 'rc-disconnected'
                      ? `Remote Control disconnected before send — cannot deliver to ${cand.name}`
                      : `${formatRemoteControlSendBlock(rcBlock)} — cannot deliver to ${cand.name}`,
                },
              }
            }
            const { permissionModeClassOf, shouldHonorPeerFromMode } =
              require('src/utils/crossSessionInbound.js') as typeof import('src/utils/crossSessionInbound.js')
            const perm = deps.permissions()
            const senderModeClass = permissionModeClassOf({
              mode: perm.mode,
              isBypassPermissionsModeAvailable:
                perm.isBypassPermissionsModeAvailable,
            })
            const fromMode = shouldHonorPeerFromMode()
              ? senderModeClass
              : undefined
            const inboundHopChain = resolveForwardedPeerHopChain(
              deps.messages(),
              false,
            )
            const result = await bridgePeers.postInterClaudeMessage(
              cand.id,
              input.message,
              {
                ...(fromMode !== undefined ? { fromMode } : {}),
                ...(inboundHopChain !== undefined ? { inboundHopChain } : {}),
                ...(deps.hookCaller !== undefined
                  ? { fromPlugin: deps.hookCaller }
                  : {}),
              },
            )
            if (!result.ok) {
              logStructuredDeliveryFailure({
                scope: 'cross-host',
                route: 'bridge',
                target: cand.name,
                errorClass: 'cross_host_bridge_failed',
                detail: result.error ?? 'unknown bridge error',
              })
              if (!result.mayHaveArrived) {
                notifyBridgePeerMessageDropped(
                  cand.name,
                  result.error ?? '',
                  'bridge',
                )
              }
              return {
                data: {
                  success: false,
                  message: bridgePeers.formatInterClaudeSendFailure(
                    cand.name,
                    result,
                  ),
                  errorClass: 'cross_host_bridge_failed',
                },
              }
            }
            setSendMessagePinOnAppState(
              deps.setAppState as unknown as Parameters<
                typeof setSendMessagePinOnAppState
              >[0],
              cand.name,
              { kind: 'bridge-session', id: cand.id },
            )
            const siblingNote =
              resolved.sameNamedSiblings && resolved.sameNamedSiblings > 0
                ? `\nNote: ${resolved.sameNamedSiblings} other agent${resolved.sameNamedSiblings === 1 ? ' is' : 's are'} also named '${cand.name}'. This went to the one this conversation confirmed; to switch, re-send with that agent's 'name [ref]' (ListAgents lists them).`
                : ''
            let message = appendSearchTruncatedSuccessSuffix(
              `“${preview}” → ${cand.name} (a Claude session on another machine, over Remote Control)${siblingNote}`,
              resolved.searchTruncated,
            )
            if (
              senderModeClass === 'bypass' &&
              (cand.environmentKind === 'anthropic_cloud' ||
                cand.id.startsWith('cse_'))
            ) {
              message = appendBypassCloudHoldWarning(message, cand.name)
            }
            // I7 — bare→bridge message+notify: deliver, refuse subscribe.
            if (notifyIdle) {
              /* eslint-disable @typescript-eslint/no-require-imports */
              const idle =
                require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
              /* eslint-enable @typescript-eslint/no-require-imports */
              message = `${message}\nNothing was subscribed either: ${idle.NOTIFY_WHEN_IDLE_THIS_MACHINE_ONLY}`
            }
            return {
              data: {
                success: true,
                message,
              },
            }
          }
          const { permissionModeClassOf, shouldHonorPeerFromMode } =
            require('src/utils/crossSessionInbound.js') as typeof import('src/utils/crossSessionInbound.js')
          // densable Xen → Jio → VEt on resolved local-session.
          const ownOrFake = refuseOwnOrImpersonatedSocket(
            input.to,
            cand.id,
            deps,
          )
          if (ownOrFake) {
            return {
              data: {
                success: false,
                message: ownOrFake.message,
                display: ownOrFake.display,
                ...(ownOrFake.kind === 'impersonation'
                  ? { degradedClass: ownOrFake.degradedClass }
                  : {}),
              },
            }
          }
          if (typeof input.message === 'string') {
            const gated = applyUdsBlankMessageGate(
              input,
              input.message,
              deps,
              callCtx.toolUseId,
              assistantMessage,
            )
            if (gated !== undefined) return gated
          }
          try {
            const perm = deps.permissions()
            const fromMode = shouldHonorPeerFromMode()
              ? permissionModeClassOf({
                  mode: perm.mode,
                  isBypassPermissionsModeAvailable:
                    perm.isBypassPermissionsModeAvailable,
                })
              : undefined
            const inboundHopChain = resolveForwardedPeerHopChain(
              deps.messages(),
              true,
            )
            await udsClient.sendToUdsSocket(cand.id, input.message, {
              ...(fromMode !== undefined ? { fromMode } : {}),
              ...(inboundHopChain !== undefined ? { inboundHopChain } : {}),
              ...(deps.hookCaller !== undefined
                ? { fromPlugin: deps.hookCaller }
                : {}),
            })
            setSendMessagePinOnAppState(
              deps.setAppState as unknown as Parameters<
                typeof setSendMessagePinOnAppState
              >[0],
              cand.name,
              { kind: 'session', id: cand.id },
            )
            const siblingNote =
              resolved.sameNamedSiblings && resolved.sameNamedSiblings > 0
                ? `\nNote: ${resolved.sameNamedSiblings} other live session${resolved.sameNamedSiblings === 1 ? ' is' : 's are'} also named '${cand.name}'. This went to the one this conversation confirmed; to switch, re-send with that session's 'name [ref]' (ListAgents lists them).`
                : ''
            const message = appendSearchTruncatedSuccessSuffix(
              `“${preview}” → ${cand.name} (another Claude session on this machine)${siblingNote}`,
              resolved.searchTruncated,
            )
            if (notifyIdle) {
              if (isNotifyWhenIdlePrincipalRefused(deps)) {
                /* eslint-disable @typescript-eslint/no-require-imports */
                const idle =
                  require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
                /* eslint-enable @typescript-eslint/no-require-imports */
                return {
                  data: {
                    success: true,
                    message: `${message}\nNothing was subscribed either: ${idle.NOTIFY_WHEN_IDLE_MAIN_ONLY}`,
                  },
                }
              }
              const sub = await maybeSubscribePeerIdle({
                to: cand.name,
                socketPath: cand.id,
                displayLabel: cand.name,
                fromMode,
                context: deps,
              })
              return {
                data: {
                  success: true,
                  message: `${message}\n${sub.modelLine}`,
                  ...(sub.errorClass ? { errorClass: sub.errorClass } : {}),
                  ...(sub.degradedClass
                    ? { degradedClass: sub.degradedClass }
                    : {}),
                },
              }
            }
            let delivered = message
            if (
              isNotifyWhenIdleStrippedByHandler(
                input,
                assistantMessage,
                callCtx.toolUseId,
              )
            ) {
              delivered = appendHandlerStrippedIdleNote(delivered)
            }
            return {
              data: {
                success: true,
                message: delivered,
              },
            }
          } catch (e) {
            // densable yZt → too_large / message_too_large (tFd text already in message)
            notifyBridgePeerMessageDropped(cand.name, e, 'socket')
            /* eslint-disable @typescript-eslint/no-require-imports */
            const { isUdsOutboundPacedError } =
              require('src/utils/udsOutboundPacer.js') as typeof import('src/utils/udsOutboundPacer.js')
            /* eslint-enable @typescript-eslint/no-require-imports */
            const udsErrorClass = isUdsMessageTooLargeError(e)
              ? 'message_too_large'
              : isUdsOutboundPacedError(e)
                ? e.errorClass
                : 'local_uds_delivery_failed'
            logStructuredDeliveryFailure({
              scope: 'local',
              route: 'uds',
              target: cand.name,
              errorClass: udsErrorClass,
              detail: errorMessage(e),
            })
            return {
              data: {
                success: false,
                message: `Failed to send to ${cand.name}: ${errorMessage(e)}`,
                errorClass: udsErrorClass,
              },
            }
          }
        }
        if (resolved.kind === 'not-found') {
          const miss = buildOwnNameMissOutcome(
            input.to,
            input.message,
            {
              closest: findClosestPeerCandidates(input.to, candidates),
              searchTruncated,
              pinnedIdentityClaimedLocally: undefined,
            },
            deps,
          )
          // Official 2.1.328 (#658): when Remote Control is off, explain that
          // cloud sessions / other computers are not listed until RC is on.
          let rcNote: string | null = null
          try {
            /* eslint-disable @typescript-eslint/no-require-imports */
            const { isReplBridgeActive } =
              require('src/bootstrap/state.js') as typeof import('src/bootstrap/state.js')
            const { isClaudeAISubscriber } =
              require('src/utils/auth.js') as typeof import('src/utils/auth.js')
            const { getAPIProvider } =
              require('src/utils/model/providers.js') as typeof import('src/utils/model/providers.js')
            const { isBridgeEnabled } =
              require('src/bridge/bridgeEnabled.js') as typeof import('src/bridge/bridgeEnabled.js')
            const { buildRemoteControlOffNote } =
              require('../ListPeersTool/ListPeersTool.js') as typeof import('../ListPeersTool/ListPeersTool.js')
            /* eslint-enable @typescript-eslint/no-require-imports */
            const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT ?? ''
            rcNote = buildRemoteControlOffNote({
              isRemoteMode: Boolean(process.env.CLAUDE_CODE_REMOTE),
              isReplBridgeActive: isReplBridgeActive(),
              isFirstPartyOAuth:
                getAPIProvider() === 'firstParty' && isClaudeAISubscriber(),
              isRcAllowed: isBridgeEnabled(),
              hasCloudAccess: cloudList.sessions.length > 0,
              isDesktop:
                entrypoint === 'claude-desktop' || entrypoint === 'desktop',
            })
          } catch (rcNoteErr) {
            logForDebugging(
              `[SendMessageTool] buildRemoteControlOffNote unavailable: ${errorMessage(rcNoteErr)}`,
            )
          }
          if (rcNote && typeof miss.data.message === 'string') {
            return {
              data: {
                ...miss.data,
                message: `${miss.data.message}\n${rcNote}`,
              },
            }
          }
          return { data: miss.data }
        }
      }

      // densable U2f — notify_when_idle never rides teammate mailbox / broadcast.
      if (notifyIdle) {
        /* eslint-disable @typescript-eslint/no-require-imports */
        const idle =
          require('src/utils/udsIdleNotify.js') as typeof import('src/utils/udsIdleNotify.js')
        /* eslint-enable @typescript-eslint/no-require-imports */
        if (pureIdleSubscribe) {
          return {
            data: {
              success: false,
              message: idle.NOTIFY_WHEN_IDLE_THIS_MACHINE_ONLY,
              errorClass: 'not_reachable',
            },
          }
        }
        // Message+notify to a non-UDS target: deliver message via mailbox below,
        // but refuse the idle subscription with an explicit note.
        if (typeof input.message === 'string') {
          const delivered = await handleMessage(
            input.to,
            input.message,
            input.summary,
            getContext(),
          )
          const base =
            typeof delivered.data.message === 'string'
              ? delivered.data.message
              : `Message sent to ${input.to}.`
          return {
            data: {
              ...delivered.data,
              message: `${base}\nNothing was subscribed either: ${idle.NOTIFY_WHEN_IDLE_THIS_MACHINE_ONLY}`,
            },
          }
        }
        return {
          data: {
            success: false,
            message: idle.NOTIFY_WHEN_IDLE_THIS_MACHINE_ONLY,
            errorClass: 'not_reachable',
          },
        }
      }

      if (typeof input.message === 'string') {
        const appStateNow = deps.getAppState()
        // Official 2.1.334 (#258): a running workflow agent takes no messages
        // and must not be resumed or mailed outside its workflow.
        if (findRunningWorkflowAgent(input.to, appStateNow.tasks)) {
          return {
            data: {
              success: false,
              message: `Agent ${input.to} is still running in a workflow and takes no messages. TaskStop with its ID, from the main conversation, stops it.`,
            },
          }
        }
        const teamName = getTeamName(appStateNow.teamContext)
        const teamFile = teamName ? await readTeamFileAsync(teamName) : null
        const resolvedTeammate = resolveTeammateByBareName({
          to: input.to,
          teamName,
          teamContextTeammates: appStateNow.teamContext?.teammates,
          teamFileMembers: teamFile?.members,
          teamLeadName: TEAM_LEAD_NAME,
        })
        return handleMessage(
          resolvedTeammate?.recipientName ?? input.to,
          input.message,
          input.summary,
          getContext(),
        )
      }

      switch (input.message.type) {
        case 'shutdown_request':
          return handleShutdownRequest(
            input.to,
            input.message.reason,
            getContext(),
          )
        case 'shutdown_response':
          if (input.message.approve) {
            return handleShutdownApproval(
              input.message.request_id,
              getContext(),
            )
          }
          return handleShutdownRejection(
            input.message.request_id,
            input.message.reason!,
          )
        case 'plan_approval_response':
          if (input.message.approve) {
            return handlePlanApproval(
              input.to,
              input.message.request_id,
              getContext(),
              input.message.feedback,
            )
          }
          return handlePlanRejection(
            input.to,
            input.message.request_id,
            input.message.feedback ?? 'Plan needs revision',
            getContext(),
          )
      }
    },
  }
}

/**
 * Official 2.1.328 (#543): warn when a session running in bypass/skip-permissions
 * mode sends a message to a cloud session, because the cloud session may hold
 * the message for user approval and drop it unread after about 5 minutes.
 */
export function appendBypassCloudHoldWarning(
  baseMessage: string,
  target: string,
): string {
  return (
    `${baseMessage}; this session skips permission prompts, so ${target} may ` +
    `hold the message for your user's approval and drop it unread after about 5 ` +
    `minutes — tell your user, who can switch this session to another permission ` +
    `mode and have you send it again`
  )
}

/**
 * Official 2.1.328 (#543): shorter display suffix for UI rendering when a
 * bypass-mode session messages a cloud session.
 */
export function appendBypassCloudHoldDisplayNote(
  display: string,
  target: string,
): string {
  return (
    `${display} (this session skips permission prompts, so ${target} may hold ` +
    `the message and drop it after about 5 minutes)`
  )
}

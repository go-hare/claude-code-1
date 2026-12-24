import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import {
  getActiveSubconversation,
  getBootstrapSession,
  getBootstrapSessionHost,
  RootSessionSlot,
} from 'src/utils/sessionHost.js'
import type {
  AutoModeUnavailableResponseRecord,
  ServerClassifierFallbackChoice,
} from 'src/utils/sessionSlots.js'

/**
 * Official EEe @178555535  - `n().requestJournal.lastMainRequestId()`
 * export alias `EEe as getLastMainRequestId`
 */
export function getLastMainRequestId(): string | undefined {
  return getBootstrapSession().requestJournal.lastMainRequestId()
}

/**
 * Official Own @178555590  - `n().requestJournal.replaceLastMainRequestId(e)`
 * export alias `Own as setLastMainRequestId`
 */
export function setLastMainRequestId(requestId: string): void {
  getBootstrapSession().requestJournal.replaceLastMainRequestId(requestId)
}

/**
 * Official l7  - `n().requestJournal.lastApiCompletionTimestamp()`
 * export alias `l7 as getLastApiCompletionTimestamp`
 */
export function getLastApiCompletionTimestamp(): number | null {
  return getBootstrapSession().requestJournal.lastApiCompletionTimestamp()
}

/**
 * Official pvt  - `n().requestJournal.replaceLastApiCompletionTimestamp(e)`
 * export alias `pvt as setLastApiCompletionTimestamp`
 */
export function setLastApiCompletionTimestamp(timestamp: number): void {
  getBootstrapSession().requestJournal.replaceLastApiCompletionTimestamp(
    timestamp,
  )
}

/**
 * Official XYe @178555998  - `n().requestJournal.replacePendingPostCompaction(!0)`
 * Mark that a compaction just occurred. The next API success event will
 * include isPostCompaction=true, then the flag auto-resets.
 */
export function markPostCompaction(): void {
  getBootstrapSession().requestJournal.replacePendingPostCompaction(true)
}

/**
 * Official $wn @178556075  - read + replacePendingPostCompaction(!1).
 * Consume the post-compaction flag. Returns true once after compaction,
 * then returns false until the next compaction.
 * export alias `$wn as consumePostCompaction`
 */
export function consumePostCompaction(): boolean {
  const was = getBootstrapSession().requestJournal.pendingPostCompaction()
  getBootstrapSession().requestJournal.replacePendingPostCompaction(false)
  return was
}

/**
 * densable `vqr`  - Foundry deployment capability map (unsupported features).
 */
export function getFoundryDeploymentCapabilities(): Map<string, Set<string>> {
  return getBootstrapSessionHost().requestLatches.foundryDeploymentCapabilities() as Map<
    string,
    Set<string>
  >
}

/**
 * densable `j2t` @175576313
 * `function j2t(){return n().host.requestLatches.thinkingHighlightsRefused()}`
 */
export function getThinkingHighlightsRefused(): boolean {
  return getBootstrapSessionHost().requestLatches.thinkingHighlightsRefused()
}

/**
 * densable `x3r` @175576396
 * `function x3r(){n().host.requestLatches.markThinkingHighlightsRefused()}`
 */
export function markThinkingHighlightsRefused(): void {
  getBootstrapSessionHost().requestLatches.markThinkingHighlightsRefused()
}

/**
 * densable `xYn` @175576214
 * `function xYn(){return n().host.requestLatches.thinkingResumptionRefused()}`
 */
export function getThinkingResumptionRefused(): boolean {
  return getBootstrapSessionHost().requestLatches.thinkingResumptionRefused()
}

/**
 * densable `R3r` @175576242
 * `function R3r(){n().host.requestLatches.markThinkingResumptionRefused()}`
 */
export function markThinkingResumptionRefused(): void {
  getBootstrapSessionHost().requestLatches.markThinkingResumptionRefused()
}

/** densable `lq.markRelayThinkingStripRecorded` @184980597 */
export function markRelayThinkingStripRecorded(reason: string): void {
  getBootstrapSessionHost().requestLatches.markRelayThinkingStripRecorded(
    reason,
  )
}

/** densable `lq.relayThinkingStripRecorded` */
export function getRelayThinkingStripRecorded(): string | null {
  return getBootstrapSessionHost().requestLatches.relayThinkingStripRecorded()
}

/** densable `lq.relayStoppedInLastDispatch` */
export function relayStoppedInLastDispatch(): boolean {
  return getBootstrapSessionHost().requestLatches.relayStoppedInLastDispatch()
}

/** densable mark for Zue `qn` */
export function markRelayStoppedInLastDispatch(): void {
  getBootstrapSessionHost().requestLatches.markRelayStoppedInLastDispatch()
}

/**
 * densable `nte` @179330824
 * `function nte(){return n().host.requestLatches.thirdPartyServerClassifierRefused()}`
 */
export function isThirdPartyServerClassifierRefused(): boolean {
  return getBootstrapSessionHost().requestLatches.thirdPartyServerClassifierRefused()
}

/**
 * densable `C5t`
 * `function C5t(){n().host.requestLatches.markThirdPartyServerClassifierRefused()}`
 */
export function markThirdPartyServerClassifierRefused(): void {
  getBootstrapSessionHost().requestLatches.markThirdPartyServerClassifierRefused()
}

/**
 * densable `UPn`
 * `function UPn(){return n().host.requestLatches.threadsHeldForServerClassifier()}`
 */
export function areThreadsHeldForServerClassifier(): boolean {
  return getBootstrapSessionHost().requestLatches.threadsHeldForServerClassifier()
}

/**
 * densable `Kio`
 * `function Kio(){n().host.requestLatches.markThreadsHeldForServerClassifier()}`
 */
export function markThreadsHeldForServerClassifier(): void {
  getBootstrapSessionHost().requestLatches.markThreadsHeldForServerClassifier()
}

/**
 * densable `Yio`
 * `function Yio(e){return n().host.requestLatches.autoModeUnavailableResponse(e)}`
 */
export function getAutoModeUnavailableResponse(
  request: unknown,
): AutoModeUnavailableResponseRecord | undefined {
  return getBootstrapSessionHost().requestLatches.autoModeUnavailableResponse(
    request,
  )
}

/**
 * densable `ydr`
 * `function ydr(e){return n().host.requestLatches.autoModeUnavailableResponsesInARow(e)}`
 */
export function countAutoModeUnavailableResponsesInARow(
  runKey: string,
  options?: { noCheckOnly?: boolean },
): number {
  return getBootstrapSessionHost().requestLatches.autoModeUnavailableResponsesInARow(
    runKey,
    options,
  )
}

export function dropAutoModeUnavailableResponsesOfOtherTurns(
  runKey: string,
  turn: number | string,
): void {
  getBootstrapSessionHost().requestLatches.dropAutoModeUnavailableResponsesOfOtherTurns(
    runKey,
    turn,
  )
}

/**
 * densable `_dr`
 * `function _dr(e,t){n().host.requestLatches.noteAutoModeUnavailableResponse(e,t)}`
 */
export function noteAutoModeUnavailableResponse(
  request: unknown,
  record: AutoModeUnavailableResponseRecord,
): void {
  getBootstrapSessionHost().requestLatches.noteAutoModeUnavailableResponse(
    request,
    record,
  )
}

/**
 * densable `Sdr`
 * `function Sdr(e){n().host.requestLatches.clearAutoModeUnavailableResponses(e)}`
 */
export function clearAutoModeUnavailableResponses(runKey: string): void {
  getBootstrapSessionHost().requestLatches.clearAutoModeUnavailableResponses(
    runKey,
  )
}

/**
 * densable `bdr`
 * `function bdr(e){n().host.requestLatches.setAutoModeUnavailableStopNotice(e)}`
 */
export function setAutoModeUnavailableStopNotice(
  notice: string | undefined,
): void {
  getBootstrapSessionHost().requestLatches.setAutoModeUnavailableStopNotice(
    notice,
  )
}

/**
 * densable `BPn`
 * `function BPn(){return n().host.requestLatches.autoModeUnavailableStopNotice()}`
 */
export function getAutoModeUnavailableStopNotice(): string | undefined {
  return getBootstrapSessionHost().requestLatches.autoModeUnavailableStopNotice()
}

/**
 * densable `Qio`
 * `function Qio(){return n().host.requestLatches.observedGateway()}`
 */
export function getObservedGateway(): string | undefined {
  return getBootstrapSessionHost().requestLatches.observedGateway()
}

/**
 * densable `Zio`
 * `function Zio(e){n().host.requestLatches.noteObservedGateway(e)}`
 */
export function noteObservedGateway(gateway: string): void {
  getBootstrapSessionHost().requestLatches.noteObservedGateway(gateway)
}

/**
 * densable `jPn`
 * `function jPn(){return n().host.requestLatches.serverClassifierFallbackChoice()}`
 */
export function getServerClassifierFallbackChoice():
  | ServerClassifierFallbackChoice
  | undefined {
  return getBootstrapSessionHost().requestLatches.serverClassifierFallbackChoice()
}

/**
 * densable `eao`
 * `function eao(e){n().host.requestLatches.setServerClassifierFallbackChoice(e)}`
 */
export function setServerClassifierFallbackChoice(
  choice: ServerClassifierFallbackChoice,
): void {
  getBootstrapSessionHost().requestLatches.setServerClassifierFallbackChoice(
    choice,
  )
}

/**
 * densable `wdr`
 * `function wdr(){n().host.requestLatches.clearServerClassifierFallbackChoice()}`
 */
export function clearServerClassifierFallbackChoice(): void {
  getBootstrapSessionHost().requestLatches.clearServerClassifierFallbackChoice()
}

/**
 * densable `tao`
 * `function tao(){return n().host.requestLatches.takeServerClassifierFallbackAnnouncement()}`
 */
export function takeServerClassifierFallbackAnnouncement(): boolean {
  return getBootstrapSessionHost().requestLatches.takeServerClassifierFallbackAnnouncement()
}

export function setLastAPIRequest(
  params: Omit<BetaMessageStreamParams, 'messages'> | null,
): void {
  getBootstrapSession().requestJournal.replaceLastAPIRequest(params)
}

export function getLastAPIRequest(): Omit<
  BetaMessageStreamParams,
  'messages'
> | null {
  return getBootstrapSession().requestJournal.lastAPIRequest() as Omit<
    BetaMessageStreamParams,
    'messages'
  > | null
}

export function setLastAPIRequestMessages(
  messages: BetaMessageStreamParams['messages'] | null,
): void {
  getBootstrapSession().requestJournal.replaceLastAPIRequestMessages(messages)
}

export function getLastAPIRequestMessages():
  | BetaMessageStreamParams['messages']
  | null {
  return getBootstrapSession().requestJournal.lastAPIRequestMessages() as
    | BetaMessageStreamParams['messages']
    | null
}

export function setLastClassifierRequests(requests: unknown[] | null): void {
  getBootstrapSession().requestJournal.replaceLastClassifierRequests(requests)
}

export function getLastClassifierRequests(): unknown[] | null {
  return getBootstrapSession().requestJournal.lastClassifierRequests() as
    | unknown[]
    | null
}

export function getPromptCache1hAllowlist(): string[] | null {
  return getBootstrapSessionHost().requestLatches.promptCache1hAllowlist()
}

export function setPromptCache1hAllowlist(allowlist: string[] | null): void {
  getBootstrapSessionHost().requestLatches.replacePromptCache1hAllowlist(
    allowlist,
  )
}

/**
 * official oTn  - `n().host.requestLatches.thinkingTypeOverrides().get(e)`
 * export alias `oTn as getThinkingTypeOverride`
 */
export function getThinkingTypeOverride(model: unknown): unknown {
  return getBootstrapSessionHost()
    .requestLatches.thinkingTypeOverrides()
    .get(model)
}

/**
 * official iTn  - `recordThinkingTypeOverride`
 * export alias `iTn as setThinkingTypeOverride`
 */
export function setThinkingTypeOverride(model: unknown, value: unknown): void {
  getBootstrapSessionHost().requestLatches.recordThinkingTypeOverride(
    model,
    value,
  )
}

/**
 * official sTn  - `getServedModelsForRequestedModel`
 */
export function getServedModelsForRequestedModel(model: unknown): unknown {
  return getBootstrapSessionHost()
    .requestLatches.servedModelsByRequestedModel()
    .get(model)
}

export function recordServedModels(model: unknown, served: unknown): void {
  getBootstrapSessionHost().requestLatches.recordServedModels(model, served)
}

/**
 * official Hvt  - `effortUnsupportedModels().has(e)`
 */
export function isEffortUnsupported(model: unknown): boolean {
  return getBootstrapSessionHost()
    .requestLatches.effortUnsupportedModels()
    .has(model)
}

/**
 * official s3t  - `markEffortUnsupported`
 */
export function markEffortUnsupported(model: unknown): void {
  getBootstrapSessionHost().requestLatches.markEffortUnsupported(model)
}

/**
 * official uTn  - `isStrictPrefixLockStoodDown`
 */
export function isStrictPrefixLockStoodDown(): boolean {
  return getBootstrapSessionHost().requestLatches.strictPrefixLockStoodDown()
}

/**
 * official HEr  - `markStrictPrefixLockStoodDown`
 */
export function markStrictPrefixLockStoodDown(): void {
  getBootstrapSessionHost().requestLatches.markStrictPrefixLockStoodDown()
}

/**
 * official dTn  - `isPerTurnEffortOkEmitted`
 */
export function isPerTurnEffortOkEmitted(): boolean {
  return getBootstrapSessionHost().requestLatches.perTurnEffortOkEmitted()
}

export function markPerTurnEffortOkEmitted(): void {
  getBootstrapSessionHost().requestLatches.markPerTurnEffortOkEmitted()
}

/**
 * official Xne  - `getInferenceProfileBackingModelCached`
 */
export function getInferenceProfileBackingModelCached(model: unknown): unknown {
  return getBootstrapSessionHost()
    .requestLatches.inferenceProfileBackingModels()
    .get(model)
}

/**
 * official fTn  - `setInferenceProfileBackingModel` / recordInferenceProfileBackingModel
 */
export function setInferenceProfileBackingModel(
  model: unknown,
  backing: unknown,
): void {
  getBootstrapSessionHost().requestLatches.recordInferenceProfileBackingModel(
    model,
    backing,
  )
}

export function getPromptCache1hEligible(): boolean | null {
  return getBootstrapSession().conversationLatches.promptCache1hEligible()
}

export function setPromptCache1hEligible(eligible: boolean | null): void {
  getBootstrapSession().conversationLatches.replacePromptCache1hEligible(
    eligible,
  )
}

/** densable 2.1.289 `Oo().pinnedFeatureValues ??= new Map()` @181542214 */
export function getPinnedFeatureValues(): Map<string, unknown> {
  return (getBootstrapSession().onceLatches.pinnedFeatureValues ??= new Map())
}

export function getAfkModeHeaderLatched(): boolean | null {
  return getBootstrapSession().conversationLatches.afkModeHeaderLatched()
}

export function setAfkModeHeaderLatched(v: boolean): void {
  getBootstrapSession().conversationLatches.replaceAfkModeHeaderLatched(v)
}

export function getFastModeHeaderLatched(): boolean | null {
  return getBootstrapSession().conversationLatches.fastModeHeaderLatched()
}

export function setFastModeHeaderLatched(v: boolean): void {
  getBootstrapSession().conversationLatches.replaceFastModeHeaderLatched(v)
}

export function getCacheEditingHeaderLatched(): boolean | null {
  return getBootstrapSession().conversationLatches.cacheEditingHeaderLatched()
}

export function setCacheEditingHeaderLatched(v: boolean): void {
  getBootstrapSession().conversationLatches.replaceCacheEditingHeaderLatched(v)
}

export function clearBetaHeaderLatches(): void {
  getBootstrapSession().conversationLatches.clearBetaHeaderLatches()
  resetRequestLatches()
}

export function getPromptId(): string | null {
  return getBootstrapSession().requestJournal.promptId()
}

export function setPromptId(id: string | null): void {
  getBootstrapSession().requestJournal.replacePromptId(id)
}

/**
 * official mTn @178583424
 * `function mTn(){return n().requestJournal.incrementPromptIndex()}`
 * export alias `mTn as incrementPromptIndex`
 */
export function incrementPromptIndex(): number {
  return getBootstrapSession().requestJournal.incrementPromptIndex()
}

/**
 * official Dvt @178583488
 * `function Dvt(){return n().requestJournal.promptIndex()}`
 * export alias `Dvt as getPromptIndex`
 * No official setPromptIndex export; uwn clear uses replacePromptIndex(0).
 */
export function getPromptIndex(): number {
  return getBootstrapSession().requestJournal.promptIndex()
}

const subStickyBetasNormalized = new WeakMap<
  Set<string>,
  { sent: Set<string>; rejected: Set<string> }
>()

/**
 * Official Yd @178582915  - `h()?.stickyBetas??n().conversationLatches.stickyBetas()`.
 */
export function getStickyBetas(): { sent: Set<string>; rejected: Set<string> } {
  const subBetas = getActiveSubconversation()?.stickyBetas
  if (subBetas !== undefined) {
    if (subBetas instanceof Set) {
      let wrapped = subStickyBetasNormalized.get(subBetas)
      if (!wrapped) {
        wrapped = { sent: subBetas, rejected: new Set<string>() }
        subStickyBetasNormalized.set(subBetas, wrapped)
      }
      return wrapped
    }
    return subBetas
  }
  return getBootstrapSession().conversationLatches.stickyBetas() as {
    sent: Set<string>
    rejected: Set<string>
  }
}

/**
 * Leftover resetStickyBetas (historical densable GRe name)  - bag unlatch.
 * SEA has no export resetStickyBetas; session clear sticky via Pvt / uGr.
 */
export function resetStickyBetas(): void {
  const sub = getActiveSubconversation()
  if (sub?.stickyBetas !== undefined) {
    if (sub.stickyBetas instanceof Set) {
      sub.stickyBetas.clear()
      subStickyBetasNormalized.delete(sub.stickyBetas)
    } else {
      sub.stickyBetas = { sent: new Set(), rejected: new Set() }
    }
    return
  }
  getBootstrapSession().conversationLatches.unlatchStickyBetas()
}

/** densable DV  - sticky-reject a beta until session clear. */
export function stickyRejectBeta(beta: string): void {
  const betas = getStickyBetas()
  betas.sent.delete(beta)
  betas.rejected.add(beta)
}

/** densable Iz  - has beta been sticky-rejected? */
export function isStickyBetaRejected(beta: string): boolean {
  return getStickyBetas().rejected.has(beta)
}

/**
 * densable tHe  - mark beta as sent (if not already rejected).
 * Used by ekd/rkd when arming server-side-fallback / fallback-credit.
 */
export function stickySendBeta(beta: string): void {
  const betas = getStickyBetas()
  if (!betas.rejected.has(beta)) {
    betas.sent.add(beta)
  }
}

/**
 * densable uFe  - beta was sent and is still active (not rejected).
 */
export function isStickyBetaSentActive(beta: string): boolean {
  return getStickyBetas().sent.has(beta) && !getStickyBetas().rejected.has(beta)
}

/** densable Gri / lTn  - `n().host.requestLatches.midConvCachePromotionRejected()`. */
export function getMidConvCachePromotionRejected(): boolean {
  return getBootstrapSessionHost().requestLatches.midConvCachePromotionRejected()
}

/**
 * densable Vri / cTn  - one-way mark.
 * `function cTn(){n().host.requestLatches.markMidConvCachePromotionRejected()}`
 */
export function markMidConvCachePromotionRejected(): void {
  getBootstrapSessionHost().requestLatches.markMidConvCachePromotionRejected()
}

/**
 * Official 2.1.347 (#585): per-session latch disabling optional API features
 * after repeated unexplained 400 errors behind gateways or on Bedrock/Vertex/Foundry,
 * cleared on `/clear` (`resetRequestLatches`).
 */
const optionalApiFeaturesDisabledSlot = new RootSessionSlot<{
  disabled: boolean
}>(() => ({ disabled: false }))

export function getOptionalApiFeaturesDisabledUntilClear(): boolean {
  return optionalApiFeaturesDisabledSlot.of(getBootstrapSession()).disabled
}

export function markOptionalApiFeaturesDisabledUntilClear(): void {
  optionalApiFeaturesDisabledSlot.of(getBootstrapSession()).disabled = true
}

/**
 * /clear /compact / tests  - official remints or resets qe; leftover calls reset().
 */
export function resetRequestLatches(): void {
  optionalApiFeaturesDisabledSlot.of(getBootstrapSession()).disabled = false
  getBootstrapSessionHost().requestLatches.reset()
}

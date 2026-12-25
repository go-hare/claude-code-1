import { APIError } from '@anthropic-ai/sdk/error'
import { isBase64ImageBlockLocallyDamaged } from 'src/utils/imageResizer.js'
import {
  clearRejectedMediaBlocksForTests,
  computeMediaBlockFingerprint,
  isRejectedMediaBlock,
  recordRejectedMediaBlock,
} from './rejectedMediaRegistry.js'

export {
  clearRejectedMediaBlocksForTests,
  computeMediaBlockFingerprint,
  isRejectedMediaBlock,
  recordRejectedMediaBlock,
}
import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { markEffortUnsupported } from 'src/bootstrap/state.js'
import {
  getOptionalApiFeaturesDisabledUntilClear,
  markOptionalApiFeaturesDisabledUntilClear,
} from 'src/bootstrap/state/requestAndLatches.js'
import {
  AFK_MODE_BETA_HEADER,
  CACHE_DIAGNOSIS_BETA_HEADER,
  CONTEXT_1M_BETA_HEADER,
  DANGEROUS_TOOL_USE_BETA_HEADER,
  EFFORT_BETA_HEADER,
  FALLBACK_CREDIT_BETA_HEADER,
  FAST_MODE_BETA_HEADER,
  MID_CONVERSATION_SYSTEM_BETA_HEADER,
  PROMPT_CACHING_SCOPE_BETA_HEADER,
  SERVER_SIDE_FALLBACK_BETA_HEADER,
  SERVER_SIDE_FALLBACK_CATEGORY_BETA_HEADER,
  STRUCTURED_OUTPUTS_BETA_HEADER,
  TASK_BUDGETS_BETA_HEADER,
  THINKING_BINDING_CONTROLS_BETA_HEADER,
  THINKING_DISPLAY_UPDATES_BETA_HEADER,
  THINKING_RESUMPTION_BETA_HEADER,
  THINKING_TOKEN_COUNT_BETA_HEADER,
} from 'src/constants/betas.js'
import { logForDebugging } from 'src/utils/debug.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
} from 'src/utils/model/providers.js'
import {
  classifyThinkingDisplayRetry,
  setPendingThinkingStripped,
  stripAllThinkingBlocks,
  takePendingThinkingStripped,
  thinkingStrippedAttachment,
} from 'src/utils/thinking.js'
import {
  markRelayThinkingStripRecorded,
  markThinkingResumptionRefused,
  stickyRejectBeta,
} from '../../../bootstrap/state.js'
import type { Tools } from '../../../Tool.js'
import type { AssistantMessage, Message } from '../../../types/message.js'
import { createAssistantAPIErrorMessage } from '../../../utils/messages.js'
import { replaceListedImagesInMessages } from '../../../utils/messages/apiNormalizer.js'
import { clearBetasCaches } from '../../../utils/betas.js'
import {
  clampEffortToCap,
  isEffortLevel,
  isInvalidEffortLevelError,
  stepDownOrgEffortCap,
} from '../../../utils/effort.js'
import {
  isApiSystemCacheControlRejected,
  isMidConvSystemRoleRejected,
  latchMidConvCachePromotionRejected,
  latchMidConvSystemRejected,
  shouldCacheControlOnApiSystem,
} from '../../../utils/midConversationSystem.js'
import {
  countStrippedImageBlocks,
  HWT_KEEP_PADDING,
  noteImageMediaStripped,
  stripStoredMediaForRequestLimit,
} from '../../../utils/subagentCacheEvict.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../analytics/index.js'
import { handleClearToolUsesRefusalError } from '../../compact/apiMicrocompact.js'
import {
  decideContext1mBetaRetry,
  findRejectedBetaHeaders,
  isModelDoesNotSupportImageInputError,
  isThinkingDisabledRefusedError,
  isUnprocessableMediaError,
  parseImageDimensionsTooLargeError,
  parseMediaErrorLocation,
  type ReplacedImagesRecord,
  stripTargetedMediaBlock,
} from '../errors.js'
import {
  getReplayedThinkingAcceptedByHost,
  isUnexplained400Or422ForReplayedThinking,
  markDisabledThinkingRefused,
  MidConvSystemRetryError,
  ReplayedThinkingProbe,
} from '../withRetry.js'
import {
  clearSessionMediaItemCap,
  countStoredMediaItems,
  getSessionMediaItemCap,
  MEDIA_ITEM_LIMIT_STEPS,
  setSessionMediaItemCap,
  shouldTriggerToolSearchRefusal,
} from './toolAndMediaHelpers.js'
import {
  AdvisorRejectionError,
  type ApiRequestAdaptationState,
  type NormalizedApiMessage,
  type Options,
  ToolSearchRefusalError,
} from './types.js'
import { ADVISOR_BETA_HEADER } from 'src/constants/betas.js'
import {
  getBootstrapSessionHost,
  HostSlot,
} from '../../../utils/sessionHost.js'

const advisorRefusalSlot = new HostSlot<{
  hostRefused: boolean
  refusedModels: Set<string>
}>(() => ({
  hostRefused: false,
  refusedModels: new Set<string>(),
}))

/**
 * Official 2.1.337 (#362 `wEd`/`kEd` in `chunk-872997pb.js@5002640`):
 * Latch advisor refusal per session host so once an advisor model or the
 * advisor tool/beta is rejected by the API, subsequent turns skip it without
 * failing every turn.
 */
export function markAdvisorRefused(model?: string): void {
  const slot = advisorRefusalSlot.of(getBootstrapSessionHost())
  const trimmed = model?.trim().toLowerCase()
  if (!trimmed) {
    slot.hostRefused = true
    return
  }
  slot.refusedModels.add(trimmed)
}

export function isAdvisorRefused(model?: string): boolean {
  const slot = advisorRefusalSlot.of(getBootstrapSessionHost())
  if (slot.hostRefused) return true
  const trimmed = model?.trim().toLowerCase()
  if (!trimmed) return false
  return slot.refusedModels.has(trimmed)
}

export function clearAdvisorRefusalForTests(): void {
  const slot = advisorRefusalSlot.of(getBootstrapSessionHost())
  slot.hostRefused = false
  slot.refusedModels.clear()
}

const noImageInputModelsSlot = new HostSlot<Set<string>>(
  () => new Set<string>(),
)

function normalizeModelKeyForNoImage(model: string): string {
  return model
    .replace(/\[1m\]$/i, '')
    .trim()
    .toLowerCase()
}

/**
 * Official 2.1.354 (#63): remember models that rejected image input so
 * subsequent turns and `/compact` strip image blocks before hitting HTTP 400.
 */
export function markModelDoesNotSupportImageInput(model: string): void {
  const key = normalizeModelKeyForNoImage(model)
  if (!key) return
  noImageInputModelsSlot.of(getBootstrapSessionHost()).add(key)
}

export function isModelMarkedNoImageInput(model: string): boolean {
  const key = normalizeModelKeyForNoImage(model)
  if (!key) return false
  return noImageInputModelsSlot.of(getBootstrapSessionHost()).has(key)
}

export function clearNoImageInputModelsForTests(): void {
  noImageInputModelsSlot.of(getBootstrapSessionHost()).clear()
}

export const IMAGE_INPUT_UNSUPPORTED_PLACEHOLDER =
  '[Image omitted: the current model does not support image input.]'

/**
 * Official 2.1.354 (#63): strip ALL image content blocks (including inside
 * `tool_result.content` arrays) from every message, replacing each with a
 * text placeholder so subsequent messages and `/compact` succeed without images.
 */
export function stripAllImageBlocksFromMessages(
  messages: readonly NormalizedApiMessage[],
): { messages: NormalizedApiMessage[]; removedCount: number } {
  let removedCount = 0
  const nextMessages = messages.map(msg => {
    if (!msg || typeof msg !== 'object') return msg
    const hasNestedMessage =
      'message' in msg &&
      msg.message !== null &&
      typeof msg.message === 'object' &&
      Array.isArray((msg.message as { content?: unknown }).content)
    const content = hasNestedMessage
      ? (msg.message as { content: unknown[] }).content
      : 'content' in msg &&
          Array.isArray((msg as unknown as { content?: unknown }).content)
        ? (msg as unknown as { content: unknown[] }).content
        : undefined
    if (!content) return msg

    let msgChanged = false
    const nextContent = content.map(block => {
      if (!block || typeof block !== 'object') return block
      const b = block as Record<string, unknown>
      if (b.type === 'image') {
        msgChanged = true
        removedCount++
        return {
          type: 'text' as const,
          text: IMAGE_INPUT_UNSUPPORTED_PLACEHOLDER,
        }
      }
      if (b.type === 'tool_result' && Array.isArray(b.content)) {
        let trChanged = false
        const nextTrContent = (b.content as unknown[]).map(nested => {
          if (
            nested &&
            typeof nested === 'object' &&
            (nested as { type?: unknown }).type === 'image'
          ) {
            trChanged = true
            removedCount++
            return {
              type: 'text' as const,
              text: IMAGE_INPUT_UNSUPPORTED_PLACEHOLDER,
            }
          }
          return nested
        })
        if (trChanged) {
          msgChanged = true
          return { ...b, content: nextTrContent }
        }
      }
      return block
    })

    if (!msgChanged) return msg
    return (
      hasNestedMessage
        ? {
            ...msg,
            message: {
              ...(msg as { message: Record<string, unknown> }).message,
              content: nextContent,
            },
          }
        : {
            ...msg,
            content: nextContent,
          }
    ) as NormalizedApiMessage
  })
  return {
    messages: removedCount > 0 ? nextMessages : [...messages],
    removedCount,
  }
}

/**
 * Betas that must be sticky-rejected across retries and subsequent turns in
 * the session when refused by the API/proxy so dynamic re-injection paths
 * (`planServerRefusalFallbackBetas`, `planFallbackCreditBeta`, cache-diagnosis,
 * fast/afk mode, structured outputs, thinking betas, etc.) do not loop 400s.
 * Excludes `CONTEXT_1M_BETA_HEADER` (handled by `decideContext1mBetaRetry`)
 * and `EFFORT_BETA_HEADER` (handled by `leavesEffortSupportAlone` / `markEffortUnsupported`).
 */
/**
 * Strip the most recent matching image or document block (including inside
 * Code Mode `tool_result.content` arrays) when the API rejects an image/PDF
 * without giving a specific `messages.N.content.M` index (#470).
 */
export function stripLatestRejectedMediaBlock(
  messages: readonly NormalizedApiMessage[],
  kind: 'image' | 'document' | 'both',
): { messages: NormalizedApiMessage[]; removed: boolean } {
  const matchesKind = (block: unknown): boolean => {
    if (!block || typeof block !== 'object') return false
    const t = (block as { type?: unknown }).type
    if (kind === 'both') return t === 'image' || t === 'document'
    return t === kind
  }

  const getMessageContent = (
    msg: NormalizedApiMessage,
  ): {
    content: unknown[] | undefined
    replace: (nextContent: unknown[]) => NormalizedApiMessage
  } => {
    const hasNestedMessage =
      'message' in msg &&
      msg.message !== null &&
      typeof msg.message === 'object' &&
      Array.isArray((msg.message as { content?: unknown }).content)
    const content = hasNestedMessage
      ? (msg.message as { content: unknown[] }).content
      : 'content' in msg &&
          Array.isArray((msg as unknown as { content?: unknown }).content)
        ? (msg as unknown as { content: unknown[] }).content
        : undefined
    return {
      content,
      replace: (nextContent: unknown[]): NormalizedApiMessage =>
        (hasNestedMessage
          ? {
              ...msg,
              message: {
                ...(msg as { message: Record<string, unknown> }).message,
                content: nextContent,
              },
            }
          : {
              ...msg,
              content: nextContent,
            }) as NormalizedApiMessage,
    }
  }

  // Official 2.1.354 (#64): when stripping an image error without an explicit
  // API block index, first strip ONLY locally damaged image blocks (e.g. a
  // damaged PNG beside valid sibling images) so good images stay in the
  // conversation instead of being dropped.
  if (kind === 'image' || kind === 'both') {
    let removedDamaged = false
    const nextMessages = messages.map(msg => {
      if (!msg || typeof msg !== 'object') return msg
      const { content, replace } = getMessageContent(msg)
      if (!content) return msg

      const damagedTopLevel = new Set<number>()
      let nestedChanged = false
      const workingContent = content.map((block, ci) => {
        if (matchesKind(block) && isBase64ImageBlockLocallyDamaged(block)) {
          recordRejectedMediaBlock(block)
          damagedTopLevel.add(ci)
          return block
        }
        if (
          block &&
          typeof block === 'object' &&
          (block as { type?: unknown }).type === 'tool_result' &&
          Array.isArray((block as { content?: unknown }).content)
        ) {
          const trContent = (block as { content: unknown[] }).content
          const damagedNested = new Set<number>()
          for (let ni = 0; ni < trContent.length; ni++) {
            const nested = trContent[ni]
            if (
              matchesKind(nested) &&
              isBase64ImageBlockLocallyDamaged(nested)
            ) {
              recordRejectedMediaBlock(nested)
              damagedNested.add(ni)
            }
          }
          if (damagedNested.size > 0) {
            nestedChanged = true
            const nextTrContent = preserveValidImagesWhenStripping(
              trContent as ReadonlyArray<{ type?: string; source?: unknown }>,
              damagedNested,
            )
            return { ...block, content: nextTrContent }
          }
        }
        return block
      })

      if (damagedTopLevel.size === 0 && !nestedChanged) return msg
      removedDamaged = true
      const finalContent =
        damagedTopLevel.size > 0
          ? preserveValidImagesWhenStripping(
              workingContent as ReadonlyArray<{
                type?: string
                source?: unknown
              }>,
              damagedTopLevel,
            )
          : workingContent
      return replace(finalContent)
    })

    if (removedDamaged) {
      return { messages: nextMessages, removed: true }
    }
  }

  for (let mi = messages.length - 1; mi >= 0; mi--) {
    const msg = messages[mi]
    if (!msg || typeof msg !== 'object') continue
    const { content, replace: withReplacedContent } = getMessageContent(msg)
    if (!content) continue

    for (let ci = content.length - 1; ci >= 0; ci--) {
      const block = content[ci]
      if (matchesKind(block)) {
        recordRejectedMediaBlock(block)
        const nextContent = preserveValidImagesWhenStripping(
          content as ReadonlyArray<{ type?: string; source?: unknown }>,
          new Set([ci]),
        )
        const nextMessages = [...messages]
        nextMessages[mi] = withReplacedContent(nextContent)
        return { messages: nextMessages, removed: true }
      }
      if (
        block &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'tool_result' &&
        Array.isArray((block as { content?: unknown }).content)
      ) {
        const trContent = (block as { content: unknown[] }).content
        for (let ni = trContent.length - 1; ni >= 0; ni--) {
          const nested = trContent[ni]
          if (matchesKind(nested)) {
            recordRejectedMediaBlock(nested)
            const nextTrContent = preserveValidImagesWhenStripping(
              trContent as ReadonlyArray<{ type?: string; source?: unknown }>,
              new Set([ni]),
            )
            const nextContent = [...content]
            nextContent[ci] = { ...block, content: nextTrContent }
            const nextMessages = [...messages]
            nextMessages[mi] = withReplacedContent(nextContent)
            return { messages: nextMessages, removed: true }
          }
        }
      }
    }
  }
  return { messages: [...messages], removed: false }
}

const STICKY_REJECTABLE_BETAS = new Set<string>(
  [
    PROMPT_CACHING_SCOPE_BETA_HEADER,
    SERVER_SIDE_FALLBACK_BETA_HEADER,
    SERVER_SIDE_FALLBACK_CATEGORY_BETA_HEADER,
    FALLBACK_CREDIT_BETA_HEADER,
    CACHE_DIAGNOSIS_BETA_HEADER,
    DANGEROUS_TOOL_USE_BETA_HEADER,
    THINKING_DISPLAY_UPDATES_BETA_HEADER,
    THINKING_BINDING_CONTROLS_BETA_HEADER,
    THINKING_TOKEN_COUNT_BETA_HEADER,
    THINKING_RESUMPTION_BETA_HEADER,
    MID_CONVERSATION_SYSTEM_BETA_HEADER,
    FAST_MODE_BETA_HEADER,
    AFK_MODE_BETA_HEADER,
    STRUCTURED_OUTPUTS_BETA_HEADER,
    TASK_BUDGETS_BETA_HEADER,
  ].filter(Boolean),
)

export function recordMediaItemCapSuccess(params: {
  options: Options
  resolvedModel: string
  sessionIdForMediaCap: string
  mediaTakenOut: Array<{ type: string }> | undefined
  state: ApiRequestAdaptationState
}): void {
  const { options, resolvedModel, sessionIdForMediaCap, mediaTakenOut, state } =
    params
  try {
    // Official 2.1.325 #1929 (`zbn(agentId, count(La, image))`): report final
    // stripped image count after a successful API response (0 clears state).
    if (mediaTakenOut !== undefined) {
      noteImageMediaStripped(
        options.agentId,
        countStrippedImageBlocks(mediaTakenOut),
      )
    }
    const existing = getSessionMediaItemCap(sessionIdForMediaCap, resolvedModel)
    if (state.pendingMediaCap === undefined) {
      if (existing?.gaveUp && existing.limit === undefined) {
        clearSessionMediaItemCap(sessionIdForMediaCap)
      } else if (existing?.gaveUp) {
        setSessionMediaItemCap(sessionIdForMediaCap, {
          ...existing,
          gaveUp: false,
        })
      }
      return
    }
    const { limit, steps, refusedAt } = state.pendingMediaCap
    state.pendingMediaCap = undefined
    setSessionMediaItemCap(sessionIdForMediaCap, {
      model: resolvedModel,
      limit: Math.min(limit, existing?.limit ?? Infinity),
      gaveUp: false,
    })
    logEvent('tengu_api_request_media_limit_lowered', {
      query_source:
        options.querySource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      media_items_refused: refusedAt,
      media_item_limit: limit,
      steps,
    })
  } catch {
    // ignore media cap telemetry errors
  }
}

/**
 * Official 2.1.334 (#311 `o8t`): consume any selectively replaced oversized
 * image record from `state` and build the synthetic API error message that
 * `normalizeMessagesForAPI` reads on subsequent turns so only those images
 * stay replaced.
 */
export function consumePendingReplacedImagesErrorMessage(
  state: ApiRequestAdaptationState,
): (AssistantMessage & { replacedImages: ReplacedImagesRecord }) | undefined {
  const pending = state.pendingReplacedImages
  if (!pending) return undefined
  state.pendingReplacedImages = undefined
  const synthetic = createAssistantAPIErrorMessage({
    content: pending.replacedImages.placeholder,
    error: 'invalid_request',
  })
  return {
    ...synthetic,
    replacedImages: pending.replacedImages,
  }
}

const IMAGE_DIMENSIONS_TOO_LARGE_MAX_STRIPS = 3

function extractProbeMessages(
  messages: readonly NormalizedApiMessage[],
): Array<{ content?: unknown }> {
  return messages.map(m => ({
    content:
      'message' in m && m.message && typeof m.message === 'object'
        ? (m.message as { content?: unknown }).content
        : 'content' in m
          ? (m as { content?: unknown }).content
          : undefined,
  }))
}

/**
 * Official 2.1.337 (#362 `kDt` in `chunk-872997pb.js@3077531`): detect HTTP 400,
 * 422, and 404 errors caused by an unsupported or rejected advisor model/tool
 * so the request can be retried once with `disableAdvisor: true` (stripping
 * `advisor_20260301` and its beta header).
 */
export function isAdvisorRejection400Error(
  error: unknown,
  advisorModel?: string,
): boolean {
  if (
    !(error instanceof APIError) ||
    (error.status !== 400 && error.status !== 422 && error.status !== 404)
  ) {
    return false
  }
  const msg = error.message ?? ''
  const lower = msg.toLowerCase()
  const normalizedAdvisor = advisorModel?.trim().toLowerCase()
  const mentionsAdvisorModel =
    normalizedAdvisor !== undefined &&
    normalizedAdvisor.length > 0 &&
    lower.includes(normalizedAdvisor)

  if (error.status === 404) {
    return mentionsAdvisorModel
  }

  const isAdvisorToolOrBetaError =
    lower.includes('advisor_20260301') ||
    lower.includes('advisor-tool-2026-03-01') ||
    lower.includes('the advisor tool is not available') ||
    lower.includes('cannot be used as an advisor') ||
    /tools\.\d+\.(?:advisor_\d+\.)?model: /i.test(msg)
  const isRejectionPhrase =
    lower.includes('not found') ||
    lower.includes('not available') ||
    lower.includes('not supported') ||
    lower.includes('invalid') ||
    lower.includes('unavailable') ||
    lower.includes('cannot be used')
  if (error.status === 422) {
    return (
      isAdvisorToolOrBetaError || (mentionsAdvisorModel && isRejectionPhrase)
    )
  }
  return (
    isAdvisorToolOrBetaError ||
    (mentionsAdvisorModel && isRejectionPhrase) ||
    ((lower.includes('advisor tool') || lower.includes('advisor model')) &&
      isRejectionPhrase)
  )
}

function isHostWideAdvisorRefusal(error: unknown): boolean {
  if (!(error instanceof APIError)) return false
  const lower = (error.message ?? '').toLowerCase()
  return (
    lower.includes('not available for this organization') ||
    lower.includes('advisor-tool-2026-03-01') ||
    lower.includes('the advisor tool is not available')
  )
}

/**
 * densable aggregator @184994549: zue → Kue → Vue → dY → dGe on unique
 * `r.onError` tokens. Yue `surface:resume-prefill` is not a retry token.
 */
export function createApiErrorAdapter(deps: {
  options: Options
  resolvedModel: string
  sessionIdForMediaCap: string
  mediaTakenOut: Array<{ type: string }> | undefined
  useSearchExtraTools: boolean
  advisorModel?: string
  filteredTools: Tools
  buildSystem: () => ApiRequestAdaptationState['system']
  state: ApiRequestAdaptationState
}): (error: unknown) => string | undefined {
  const {
    options,
    resolvedModel,
    sessionIdForMediaCap,
    mediaTakenOut,
    useSearchExtraTools,
    advisorModel,
    filteredTools,
    buildSystem,
    state,
  } = deps

  const recordRejectedBeta = (header: string): void => {
    state.rejectedBetas ??= new Set<string>()
    state.rejectedBetas.add(header)
  }

  const replayedThinkingAcceptedBy = getReplayedThinkingAcceptedByHost()
  const replayedThinkingProbe = new ReplayedThinkingProbe(
    replayedThinkingAcceptedBy,
    options.model,
    options.querySource,
  )
  let replayedThinkingSnapshot:
    | {
        messagesForAPI: NormalizedApiMessage[]
        pendingThinkingStripped: ReturnType<typeof takePendingThinkingStripped>
      }
    | undefined
  let replayedThinkingStrippedRef: NormalizedApiMessage[] | undefined
  const restoreReplayedThinkingIfUnchanged = (): void => {
    const unchanged =
      replayedThinkingSnapshot !== undefined &&
      state.messagesForAPI === replayedThinkingStrippedRef
    if (unchanged && replayedThinkingSnapshot !== undefined) {
      state.messagesForAPI = replayedThinkingSnapshot.messagesForAPI
      // Clear the 'all' strip attachment stashed by the probe and restore any
      // prior pending attachment (matching official 2.1.334 `i8t`).
      takePendingThinkingStripped()
      if (replayedThinkingSnapshot.pendingThinkingStripped !== undefined) {
        setPendingThinkingStripped(
          replayedThinkingSnapshot.pendingThinkingStripped,
        )
      }
    }
    logForDebugging(
      `[thinking] the request sent without its earlier thinking was refused too, or another recovery took over. ${unchanged ? 'That thinking is back in the request, and no strip is recorded.' : 'The messages were rewritten meanwhile, so the thinking stays out.'}`,
      { level: 'warn' },
    )
    replayedThinkingSnapshot = undefined
    replayedThinkingStrippedRef = undefined
  }
  state.onReplayedThinkingReplyBegun = () => {
    replayedThinkingProbe.onReplyBegun(
      extractProbeMessages(state.messagesForAPI),
    )
  }

  const tryEarlierAdaptations = (error: unknown): string | undefined => {
    const lastBetas = state.lastRequestBetas ?? []
    const token = classifyThinkingDisplayRetry(
      error,
      state.lastSentThinkingDisplay,
      lastBetas,
      options.model,
      {
        carriedBindingControls: state.lastSentBindingControls,
        carriedTokenCount: state.lastSentTokenCount,
        bindingControlsOnThirdParty: state.lastBindingControlsOnThirdParty,
        messages: state.messagesForAPI as Message[],
        onMessagesHealed: (next, kind) => {
          // densable od(stripped, "error_recovery", true)
          void kind
          state.messagesForAPI = next as NormalizedApiMessage[]
        },
        onThinkingStripped: att => {
          // densable Xue(Ps.from) then Zue() yield after message_stop
          setPendingThinkingStripped(att)
          markRelayThinkingStripRecorded('marker')
        },
        prefixLockAttempt: state.prefixLockStripAttempt + 1,
        resumeIncompleteThinking: options.resumeIncompleteThinking,
        leavesEffortSupportAlone: options.leavesEffortSupportAlone,
        querySource: options.querySource,
      },
    )
    if (token === 'retry:thinking-display-updates') {
      recordRejectedBeta(THINKING_DISPLAY_UPDATES_BETA_HEADER)
      state.betas = state.betas.filter(
        b => b !== THINKING_DISPLAY_UPDATES_BETA_HEADER,
      )
    }
    if (token === 'retry:thinking-binding-controls') {
      state.lastSentBindingControls = false
      recordRejectedBeta(THINKING_BINDING_CONTROLS_BETA_HEADER)
      state.betas = state.betas.filter(
        b => b !== THINKING_BINDING_CONTROLS_BETA_HEADER,
      )
    }
    if (token === 'retry:thinking-token-count-beta') {
      state.lastSentTokenCount = false
      recordRejectedBeta(THINKING_TOKEN_COUNT_BETA_HEADER)
      state.betas = state.betas.filter(
        b => b !== THINKING_TOKEN_COUNT_BETA_HEADER,
      )
    }
    if (token === 'retry:thinking-resumption-beta') {
      recordRejectedBeta(THINKING_RESUMPTION_BETA_HEADER)
      stickyRejectBeta(THINKING_RESUMPTION_BETA_HEADER)
      state.betas = state.betas.filter(
        b => b !== THINKING_RESUMPTION_BETA_HEADER,
      )
    }
    // densable aQ @184994206 — d3r latch is in classifyThinkingTypeRetry;
    // paramsFromContext reads Lyn(h.model) on the retry.
    if (token === 'retry:thinking-type') {
      void token
    }
    if (token?.startsWith('retry:prefix-lock-strip')) {
      state.prefixLockStripAttempt += 1
    }
    if (
      token === 'retry:safeguards' ||
      token === 'retry:safeguards-unclaimed'
    ) {
      recordRejectedBeta(DANGEROUS_TOOL_USE_BETA_HEADER)
      state.betas = state.betas.filter(
        b => b !== DANGEROUS_TOOL_USE_BETA_HEADER,
      )
    }
    if (token === 'retry:effort-unsupported') {
      recordRejectedBeta(EFFORT_BETA_HEADER)
      state.betas = state.betas.filter(b => b !== EFFORT_BETA_HEADER)
      if (options.leavesEffortSupportAlone) {
        state.effort = undefined
      }
    }
    if (token != null) {
      return token
    }

    // Official 2.1.328 `JXo` / `Gjn` (`chunk@294254613.js:2034842, 3401046`):
    // HTTP 400 refusing `clear_tool_uses_20250919` latches the model for the
    // process, strips the edit for this request, and retries cleanly.
    if (
      state.lastSentClearToolUses &&
      handleClearToolUsesRefusalError(error, options.model)
    ) {
      state.clearToolUsesDisabledForRequest = true
      state.lastSentClearToolUses = false
      return 'retry:tool-result-clearing-edit'
    }

    // Official 2.1.314 k0o — API 400 "Invalid effort level" from org cap:
    // step down one effort level, latch for this session, and retry.
    if (
      isInvalidEffortLevelError(error) &&
      options.querySource !== 'auto_mode' &&
      options.querySource !== 'auto_mode_investigator'
    ) {
      const sentEffort =
        state.effortLevelForTranscript ??
        (typeof state.effort === 'string' && isEffortLevel(state.effort)
          ? state.effort
          : undefined)
      if (sentEffort !== undefined) {
        const nextCap = stepDownOrgEffortCap(options.model, sentEffort)
        if (nextCap !== undefined) {
          state.effort = clampEffortToCap(state.effort, nextCap)
          logForDebugging(
            `[effort] the API refused effort '${sentEffort}' as above the organization's cap for model ${options.model}. Sending the request again at no more than '${nextCap}', as later requests to this model will be.`,
            { level: 'warn' },
          )
          return `retry:org-effort-cap:${nextCap}`
        }
      }
    }

    // Official s9o / nwt (#12 / 2.1.328) — runs BEFORE d9o (decideContext1mBetaRetry)
    // in N9o = [..., s9o, OTe, d9o, ...]. Strip all rejected non-1m beta headers at
    // once (including non-400 statuses such as 422) and log tengu_beta_400_healed.
    // Exclude CONTEXT_1M_BETA_HEADER (official Jcs) so it is exclusively handled
    // by decideContext1mBetaRetry and never silently stripped on direct 1P.
    const nonContext1mSentBetas = [
      ...lastBetas,
      ...state.lastRequestBedrockBetas,
    ].filter(b => b !== CONTEXT_1M_BETA_HEADER)
    const rejectedBetas = findRejectedBetaHeaders(error, nonContext1mSentBetas)
    if (rejectedBetas.length > 0) {
      const rejectedSet = new Set(rejectedBetas.map(r => r.header))
      state.betas = state.betas.filter(b => !rejectedSet.has(b))
      for (const h of rejectedSet) {
        state.strippedBedrockBetas.add(h)
        recordRejectedBeta(h)
        if (STICKY_REJECTABLE_BETAS.has(h)) {
          stickyRejectBeta(h)
        }
        if (h === THINKING_RESUMPTION_BETA_HEADER) {
          markThinkingResumptionRefused()
        }
      }
      if (rejectedSet.has(PROMPT_CACHING_SCOPE_BETA_HEADER)) {
        state.system = buildSystem()
      }
      if (
        rejectedSet.has(MID_CONVERSATION_SYSTEM_BETA_HEADER) &&
        state.midConvFallback
      ) {
        state.messagesForAPI = state.midConvFallback()
        state.midConvFallback = null
        clearBetasCaches()
      }
      if (
        rejectedSet.has(EFFORT_BETA_HEADER) &&
        error instanceof APIError &&
        error.status === 400
      ) {
        if (options.leavesEffortSupportAlone) {
          state.effort = undefined
        } else {
          markEffortUnsupported(options.model)
        }
      }
      for (const match of rejectedBetas) {
        logEvent('tengu_beta_400_healed', {
          beta: match.header as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          model:
            options.model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          provider:
            getAPIProvider() as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          ...(error instanceof APIError && { status: error.status }),
          only_mentioned: match.onlyMentioned,
        })
      }
      return `retry:beta-rejected:${rejectedBetas.map(r => r.header).join(',')}`
    }

    // Official d9o / Rve (2.1.295 #358 / 2.1.328) — runs AFTER s9o so dual-beta
    // 400s (e.g. rejecting both effort and context-1m) strip the non-1m beta first,
    // then retry without context-1m on the next attempt and latch
    // markContext1mBetaRefusedForModel on retry success, while direct Anthropic
    // providers (1P or anthropicAws with default base URL) never silently strip
    // context-1m. Check both header betas and Bedrock extra body betas.
    const provider = getAPIProvider()
    const isDirectAnthropicProvider =
      (provider === 'firstParty' && isFirstPartyAnthropicBaseUrl()) ||
      (provider === 'anthropicAws' && !process.env.ANTHROPIC_AWS_BASE_URL)
    const hasContext1mBeta =
      lastBetas.includes(CONTEXT_1M_BETA_HEADER) ||
      state.lastRequestBedrockBetas.includes(CONTEXT_1M_BETA_HEADER)
    const context1mRetry = decideContext1mBetaRetry({
      error,
      phase: state.context1mBetaRetryPhase,
      context1mBetaSent: hasContext1mBeta,
      isDirectAnthropicProvider,
      isFirstParty: isDirectAnthropicProvider,
    })
    state.context1mBetaRetryPhase = context1mRetry.nextPhase
    if (context1mRetry.action === 'retry:context-1m-beta') {
      logForDebugging(
        `[betas] an HTTP 400 ${context1mRetry.nextPhase === 'retrying' ? 'reads as the backend rejecting' : 'says "invalid beta flag", which may be about'} ${CONTEXT_1M_BETA_HEADER}; resending once without it`,
        { level: 'warn' },
      )
      return 'retry:context-1m-beta'
    }

    // Official 2.1.354 (#63): when a model rejects image input ("does not
    // support image input"), strip all image blocks and retry without images
    // (instead of permanently breaking subsequent turns / `/compact` or
    // falling back via `--fallback-model`).
    if (isModelDoesNotSupportImageInputError(error)) {
      markModelDoesNotSupportImageInput(options.model)
      if (resolvedModel !== options.model) {
        markModelDoesNotSupportImageInput(resolvedModel)
      }
      const stripped = stripAllImageBlocksFromMessages(state.messagesForAPI)
      if (stripped.removedCount > 0) {
        state.messagesForAPI = stripped.messages
        if (state.midConvFallback) {
          const prevFallback = state.midConvFallback
          state.midConvFallback = () =>
            stripAllImageBlocksFromMessages(prevFallback()).messages
        }
        const prevNotice = state.pendingMediaStrippedNotice ?? {
          refusedImages: 0,
          withdrawnImages: 0,
          refusedDocuments: 0,
        }
        state.pendingMediaStrippedNotice = {
          ...prevNotice,
          refusedImages: prevNotice.refusedImages + stripped.removedCount,
        }
        logForDebugging(
          `[media-strip] Model ${options.model} does not support image input; stripped ${stripped.removedCount} image block(s) and retrying without images`,
          { level: 'warn' },
        )
        return 'retry:strip-unsupported-images'
      }
    }

    // Official OLt (#13) — strip oldest images/documents on unprocessable
    // media limit rejection and step down through [510, 255, 127].
    const existingCap = getSessionMediaItemCap(
      sessionIdForMediaCap,
      resolvedModel,
    )
    if (isUnprocessableMediaError(error) && !existingCap?.gaveUp) {
      const currentCount = countStoredMediaItems(state.messagesForAPI)
      const capBound = Math.min(
        currentCount,
        state.pendingMediaCap?.limit ?? Infinity,
      )
      const nextLimit = MEDIA_ITEM_LIMIT_STEPS.find(step => step < capBound)
      if (nextLimit === undefined) {
        if (state.pendingMediaCap !== undefined) {
          const { steps, refusedAt } = state.pendingMediaCap
          state.pendingMediaCap = undefined
          setSessionMediaItemCap(sessionIdForMediaCap, {
            model: resolvedModel,
            limit: existingCap?.limit,
            gaveUp: true,
          })
          logForDebugging(
            `[media-item-limit] The model still refuses this request as unprocessable with ${currentCount} images and documents left. Not removing any more.`,
            { level: 'warn' },
          )
          logEvent('tengu_api_request_media_limit_gave_up', {
            query_source:
              options.querySource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            media_items_refused: refusedAt,
            steps,
          })
        }
        return undefined
      }
      const stripToLimit = (
        msgs: NormalizedApiMessage[],
        recordStripped = false,
      ) => {
        const collector = recordStripped ? mediaTakenOut : undefined
        const next = stripStoredMediaForRequestLimit(
          msgs,
          nextLimit,
          HWT_KEEP_PADDING,
          Number.POSITIVE_INFINITY,
          0,
          collector,
        )
        if (collector && collector.length > 0) {
          const strippedImages = countStrippedImageBlocks(collector)
          if (strippedImages > 0) {
            noteImageMediaStripped(options.agentId, strippedImages)
          }
        }
        return next
      }
      state.messagesForAPI = stripToLimit(state.messagesForAPI, true)
      if (state.midConvFallback) {
        const prevFallback = state.midConvFallback
        state.midConvFallback = () => stripToLimit(prevFallback())
      }
      state.pendingMediaCap = {
        limit: nextLimit,
        steps: (state.pendingMediaCap?.steps ?? 0) + 1,
        refusedAt: state.pendingMediaCap?.refusedAt ?? currentCount,
      }
      logForDebugging(
        `[media-item-limit] The model refused this request as unprocessable. It held ${currentCount} images and documents; the oldest were removed to fit a limit of ${nextLimit}, and it is being sent again. If it is answered, this conversation keeps that limit.`,
        { level: 'warn' },
      )
      return `retry:media-item-limit:${nextLimit}`
    }

    // Official 2.1.334 (#311 `Eur` / `_Md` / `orn`): when a 400 reports
    // `image_dimensions_too_large` with explicit wire `paths`, selectively
    // replace ONLY those listed images and record `replacedImages` so later
    // turns keep them replaced without stripping other images.
    if (error instanceof APIError && error.status === 400) {
      const imgDimDetails = parseImageDimensionsTooLargeError(error)
      if (imgDimDetails) {
        const stripCount = state.replacedImagesStripCount ?? 0
        if (stripCount < IMAGE_DIMENSIONS_TOO_LARGE_MAX_STRIPS) {
          const wireMessages =
            state.lastSentWireMessages ??
            state.messagesForAPI.map(m =>
              'message' in m && m.message && typeof m.message === 'object'
                ? m.message
                : m,
            )
          const replaced = replaceListedImagesInMessages(
            state.messagesForAPI,
            wireMessages,
            imgDimDetails,
            state.pendingReplacedImages?.replacedImages.placeholder,
          )
          if (replaced) {
            const nextCount = stripCount + 1
            state.replacedImagesStripCount = nextCount
            state.messagesForAPI = replaced.messages
            if (state.midConvFallback) {
              const prevFallback = state.midConvFallback
              state.midConvFallback = () =>
                replaceListedImagesInMessages(
                  prevFallback(),
                  wireMessages,
                  imgDimDetails,
                  replaced.replacedImages.placeholder,
                )?.messages ?? prevFallback()
            }
            const mergedSources = Array.from(
              new Set([
                ...(state.pendingReplacedImages?.replacedImages.sources ?? []),
                ...replaced.replacedImages.sources,
              ]),
            )
            state.pendingReplacedImages = {
              reason: error.message,
              replacedImages: {
                placeholder: replaced.replacedImages.placeholder,
                sources: mergedSources,
              },
            }
            logForDebugging(
              `[media-strip] Selectively replaced ${replaced.replacedImages.sources.length} oversized image(s) (>${imgDimDetails.max_side_length_pixels}px) and retrying`,
              { level: 'warn' },
            )
            logEvent('tengu_media_block_strip_retry', {
              kind: 'image' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              targeted: 1,
            })
            return `retry:media-strip-too-large:${nextCount}`
          }
        }
        return undefined
      }

      // Official 2.1.326 (#47) `F7s` / `qir` / `c9t`: when a 400 error points at
      // a specific message/content(/tool_result.content) image or PDF block,
      // remove ONLY that failing block and retry instead of dropping sibling PDFs
      // or triggering the ToolSearchRefusalError catch-all (which drops deferred
      // tools and busts the prompt cache).
      const mediaLoc = parseMediaErrorLocation(error.message)
      const boundedErrMsg =
        error.message.length > 16_384
          ? error.message.slice(0, 16_384)
          : error.message
      if (
        mediaLoc &&
        mediaLoc.messageIdx !== undefined &&
        mediaLoc.contentIdx !== undefined
      ) {
        const pairKey = `${mediaLoc.messageIdx}.${mediaLoc.contentIdx}`
        const priorNestedCount =
          state.targetedMediaStripCounts.get(pairKey) ?? 0
        const effectiveNestedIdx =
          mediaLoc.nestedContentIdx !== undefined && priorNestedCount < 3
            ? mediaLoc.nestedContentIdx
            : undefined
        const stripped = stripTargetedMediaBlock(
          state.messagesForAPI as Message[],
          {
            messageIdx: mediaLoc.messageIdx,
            contentIdx: mediaLoc.contentIdx,
            nestedContentIdx: effectiveNestedIdx,
            kind: mediaLoc.kind,
          },
          boundedErrMsg,
        )
        if (stripped.removed) {
          // Official 2.1.334 (#470): record the rejected block's fingerprint
          // and also keep `midConvFallback` in sync so the rejected image/PDF
          // is never sent again on fallback or subsequent turns.
          const targetMsg = state.messagesForAPI[mediaLoc.messageIdx]
          const targetContent =
            targetMsg &&
            'message' in targetMsg &&
            targetMsg.message &&
            typeof targetMsg.message === 'object' &&
            Array.isArray(targetMsg.message.content)
              ? targetMsg.message.content
              : targetMsg &&
                  'content' in targetMsg &&
                  Array.isArray(
                    (targetMsg as unknown as { content?: unknown }).content,
                  )
                ? (targetMsg as unknown as { content: unknown[] }).content
                : undefined
          const targetBlock = targetContent?.[mediaLoc.contentIdx]
          if (
            effectiveNestedIdx !== undefined &&
            targetBlock &&
            typeof targetBlock === 'object' &&
            Array.isArray((targetBlock as { content?: unknown[] }).content)
          ) {
            recordRejectedMediaBlock(
              (targetBlock as { content: unknown[] }).content[
                effectiveNestedIdx
              ],
            )
          } else if (
            targetBlock &&
            typeof targetBlock === 'object' &&
            (targetBlock as { type?: unknown }).type === 'tool_result' &&
            Array.isArray((targetBlock as { content?: unknown[] }).content)
          ) {
            for (const item of (targetBlock as { content: unknown[] })
              .content) {
              if (
                item &&
                typeof item === 'object' &&
                (item as { type?: unknown }).type === mediaLoc.kind
              ) {
                recordRejectedMediaBlock(item)
              }
            }
          } else {
            recordRejectedMediaBlock(targetBlock)
          }
          state.messagesForAPI = stripped.messages as NormalizedApiMessage[]
          if (state.midConvFallback) {
            const prevFallback = state.midConvFallback
            state.midConvFallback = () =>
              stripTargetedMediaBlock(
                prevFallback() as Message[],
                {
                  messageIdx: mediaLoc.messageIdx!,
                  contentIdx: mediaLoc.contentIdx!,
                  nestedContentIdx: effectiveNestedIdx,
                  kind: mediaLoc.kind,
                },
                boundedErrMsg,
              ).messages as NormalizedApiMessage[]
          }
          if (effectiveNestedIdx !== undefined) {
            state.targetedMediaStripCounts.set(pairKey, priorNestedCount + 1)
          }
          const prevNotice = state.pendingMediaStrippedNotice ?? {
            refusedImages: 0,
            withdrawnImages: 0,
            refusedDocuments: 0,
          }
          state.pendingMediaStrippedNotice = {
            ...prevNotice,
            refusedImages:
              prevNotice.refusedImages + (mediaLoc.kind === 'image' ? 1 : 0),
            refusedDocuments:
              prevNotice.refusedDocuments +
              (mediaLoc.kind === 'document' ? 1 : 0),
          }
          const locDesc =
            effectiveNestedIdx !== undefined
              ? `${pairKey}.tool_result.content.${effectiveNestedIdx}`
              : pairKey
          logForDebugging(
            `[media-strip] Removed rejected ${mediaLoc.kind} at messages.${locDesc} and retrying`,
            { level: 'warn' },
          )
          return `retry:targeted-media:${locDesc}`
        }
      } else if (
        mediaLoc?.kind === 'image' ||
        mediaLoc?.kind === 'document' ||
        /could not process (?:image|pdf)/i.test(boundedErrMsg)
      ) {
        // Official 2.1.334 (#470): when the API rejects an image or PDF
        // (e.g. inside a Code Mode REPL tool_result) without specifying a
        // message/content index, strip the latest matching media block and
        // record its fingerprint so it is not sent again.
        const fallbackKind =
          mediaLoc?.kind === 'document' || /pdf/i.test(boundedErrMsg)
            ? 'document'
            : mediaLoc?.kind === 'image' || /image/i.test(boundedErrMsg)
              ? 'image'
              : 'both'
        const stripped = stripLatestRejectedMediaBlock(
          state.messagesForAPI,
          fallbackKind,
        )
        if (stripped.removed) {
          state.messagesForAPI = stripped.messages
          if (state.midConvFallback) {
            const prevFallback = state.midConvFallback
            state.midConvFallback = () =>
              stripLatestRejectedMediaBlock(prevFallback(), fallbackKind)
                .messages
          }
          const prevNotice = state.pendingMediaStrippedNotice ?? {
            refusedImages: 0,
            withdrawnImages: 0,
            refusedDocuments: 0,
          }
          state.pendingMediaStrippedNotice = {
            ...prevNotice,
            refusedImages:
              prevNotice.refusedImages + (fallbackKind !== 'document' ? 1 : 0),
            refusedDocuments:
              prevNotice.refusedDocuments +
              (fallbackKind === 'document' ? 1 : 0),
          }
          logForDebugging(
            `[media-strip] Removed latest rejected ${fallbackKind} block and retrying`,
            { level: 'warn' },
          )
          return `retry:latest-media:${fallbackKind}`
        }
      }
    }

    // Official jit.resolve (2.1.300 #790) — degrade refused MCP tool schema
    // to { type: 'object' } and retry.
    const toolSchemaRetry = state.toolSchemaResolver.resolve(
      error,
      state.lastSentToolSchemas,
      filteredTools,
      options.querySource,
    )
    if (toolSchemaRetry !== undefined) {
      return toolSchemaRetry
    }

    // Official 2.1.323 (#1987): recover from mid-conversation role:"system" and
    // api_system cache_control rejections on non-streaming requests as well as
    // streaming requests via the shared `onError` handler.
    if (error instanceof APIError && error.status === 400) {
      if (state.midConvFallback && isMidConvSystemRoleRejected(error)) {
        state.messagesForAPI = state.midConvFallback()
        state.midConvFallback = null
        latchMidConvSystemRejected()
        clearBetasCaches()
        state.betas = state.betas.filter(
          b => b !== MID_CONVERSATION_SYSTEM_BETA_HEADER,
        )
        logForDebugging(
          '[mid-conv-system] server rejected role:"system" — falling back to a body with no {role:"system"} turn, sticky-rejecting the beta until /clear or /compact',
          { level: 'warn' },
        )
        return 'retry:mid-conv-system'
      }
      if (
        shouldCacheControlOnApiSystem() &&
        isApiSystemCacheControlRejected(error)
      ) {
        latchMidConvCachePromotionRejected()
        logForDebugging(
          '[mid-conv-system] proxy rejected cache_control on the api_system tail — demoting the breakpoint to the trailing message for this conversation',
          { level: 'warn' },
        )
        return 'retry:api-system-cache-demote'
      }
    }

    // Official 2.1.337 (#362): if the API rejects the advisor model/tool with
    // HTTP 400/422/404, latch refusal, strip advisor tool & beta, and retry
    // once with `disableAdvisor: true` before falling into ToolSearchRefusalError
    // or terminal error formatting.
    if (
      !options.disableAdvisor &&
      !options._advisorRejectionRetried &&
      (advisorModel !== undefined ||
        state.betas.includes(ADVISOR_BETA_HEADER)) &&
      isAdvisorRejection400Error(error, advisorModel)
    ) {
      if (isHostWideAdvisorRefusal(error)) {
        markAdvisorRefused()
      } else {
        markAdvisorRefused(advisorModel)
      }
      logForDebugging(
        `[AdvisorTool] HTTP ${(error as APIError).status} advisor rejection for model ${options.model}; retrying without advisor tool or beta`,
        { level: 'warn' },
      )
      throw new AdvisorRejectionError(error)
    }

    // Official 2.1.328 `DTe` / `N9e` (LAST in `N9o`, AFTER mid-conv-system and
    // all targeted error recoveries): retry without deferred tools on 400/422
    // refusal, gated on direct-1P `defer_loading` and excluding withRetry/Foundry
    // errors.
    if (
      shouldTriggerToolSearchRefusal({
        error,
        useSearchExtraTools,
        alreadyRetried: options._toolSearchRefusalRetried === true,
        isDirectAnthropicProvider,
        provider,
        model: options.model,
      })
    ) {
      const apiErr = error as APIError
      logForDebugging(
        `[ToolSearch] HTTP ${apiErr.status}; sending the request again without deferred tools`,
        { level: 'warn' },
      )
      throw new ToolSearchRefusalError(error)
    }

    // Official 2.1.334 #427 (`ono`): when the API refuses
    // `thinking: { type: 'disabled' }` on a model that doesn't accept turning
    // thinking off, remember the model for this session and resend without the
    // `thinking` field so the model may think on those requests.
    if (
      state.lastSentDisabledThinking &&
      isThinkingDisabledRefusedError(error)
    ) {
      markDisabledThinkingRefused(options.model)
      if (resolvedModel !== options.model) {
        markDisabledThinkingRefused(resolvedModel)
      }
      logForDebugging(
        `[thinking] the API refused thinking:{type:'disabled'} for model ${options.model}. Sending the request again without the thinking field, so the model may think; Claude Code will not send 'disabled' to this model again until a provider or route switch or a reset such as /clear, /compact, /cd, a worktree switch or resume.`,
        { level: 'warn' },
      )
      logEvent(
        'tengu_api_thinking_off_field_refused' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        {
          reason:
            'thinking_disabled_refused' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          model:
            options.model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        },
      )
      return 'retry:thinking-disabled-refused'
    }

    return undefined
  }

  let unexplained400Or422RetryCount = 0

  return (error: unknown): string | undefined => {
    if (replayedThinkingProbe.isRefusedToo(error)) {
      restoreReplayedThinkingIfUnchanged()
    }
    let earlierToken: string | undefined
    try {
      earlierToken = tryEarlierAdaptations(error)
    } catch (err) {
      if (replayedThinkingProbe.giveWay()) {
        restoreReplayedThinkingIfUnchanged()
      }
      throw err
    }
    if (earlierToken !== undefined) {
      if (replayedThinkingProbe.giveWay()) {
        restoreReplayedThinkingIfUnchanged()
      }
      return earlierToken
    }

    // Official 2.1.348 (#442): cap total unexplained 400/422 gateway recovery
    // retries per request so stacked probes (replayed-thinking repeat/strip +
    // unexplained-400 repeat/disable-optional-features) cannot send a message
    // up to 13 times later in a session.
    if (unexplained400Or422RetryCount >= MAX_UNEXPLAINED_400_422_RETRIES) {
      return undefined
    }

    // Official 2.1.334 #433 (`a8t` / `Mxt`): when a gateway rewrites an
    // unexplained 400 or 422 on a request carrying earlier thinking blocks,
    // silently resend once, then resend without earlier thinking blocks.
    const apiMessagesForProbe = extractProbeMessages(state.messagesForAPI)
    if (isUnexplained400Or422ForReplayedThinking(error)) {
      const step = replayedThinkingProbe.nextStep(apiMessagesForProbe)
      if (step === 'repeat') {
        logForDebugging(
          '[thinking] unexplained HTTP 400 or 422 on a request that sent earlier thinking back; sending the same request once more.',
          { level: 'warn' },
        )
        replayedThinkingProbe.take('repeat', error)
        unexplained400Or422RetryCount++
        // Prevent decideUnexplained400Recovery from issuing a second blind repeat
        if (
          !state.unexplained400RetryPhase ||
          state.unexplained400RetryPhase === 'none'
        ) {
          state.unexplained400RetryPhase = 'retried_once'
        }
        return 'retry:replayed-thinking-probe-repeat'
      }
      if (step === 'strip') {
        const stripped = stripAllThinkingBlocks(
          state.messagesForAPI as Message[],
        )
        if (stripped === state.messagesForAPI) {
          return undefined
        }
        const prevPendingThinkingStripped = takePendingThinkingStripped()
        replayedThinkingSnapshot = {
          messagesForAPI: state.messagesForAPI,
          pendingThinkingStripped: prevPendingThinkingStripped,
        }
        state.messagesForAPI = stripped as NormalizedApiMessage[]
        replayedThinkingStrippedRef = state.messagesForAPI
        setPendingThinkingStripped(thinkingStrippedAttachment('all'))
        logForDebugging(
          '[thinking] unexplained HTTP 400 or 422 on a request that sent earlier thinking back; stripping all thinking blocks and retrying.',
          { level: 'warn' },
        )
        replayedThinkingProbe.take('strip', error)
        unexplained400Or422RetryCount++
        return 'retry:replayed-thinking-probe'
      }
    }

    // Official 2.1.347 (#585): unexplained 400 errors behind gateways and on
    // Bedrock, Vertex, and Foundry retry once with the same request, then turn
    // off optional API features (betas, effort, context management edits)
    // until `/clear` (`resetRequestLatches`). Only applies when the request
    // actually carried optional API features that can be turned off.
    const hasOptionalApiFeatures =
      state.betas.length > 0 ||
      state.lastRequestBedrockBetas.length > 0 ||
      state.effort !== undefined ||
      state.lastSentClearToolUses
    const unexplainedDecision = decideUnexplained400Recovery({
      error,
      provider: getAPIProvider(),
      phase: state.unexplained400RetryPhase ?? 'none',
      optionalFeaturesAlreadyDisabled:
        getOptionalApiFeaturesDisabledUntilClear(),
      hasOptionalApiFeatures,
    })
    if (unexplainedDecision === 'retry_once') {
      state.unexplained400RetryPhase = 'retried_once'
      unexplained400Or422RetryCount++
      logForDebugging(
        '[api-400] unexplained HTTP 400 behind gateway or on Bedrock/Vertex/Foundry; retrying once.',
        { level: 'warn' },
      )
      return 'retry:unexplained-400-repeat'
    }
    if (unexplainedDecision === 'disable_optional_features') {
      state.unexplained400RetryPhase = 'disabled_optional_features'
      unexplained400Or422RetryCount++
      markOptionalApiFeaturesDisabledUntilClear()
      state.betas = []
      state.effort = undefined
      state.clearToolUsesDisabledForRequest = true
      clearBetasCaches()
      logForDebugging(
        '[api-400] unexplained HTTP 400 persisted after retry; turning off optional API features until /clear.',
        { level: 'warn' },
      )
      return 'retry:unexplained-400-disable-optional-features'
    }

    return undefined
  }
}

/**
 * Official 2.1.348 (#442): maximum unexplained HTTP 400/422 gateway recovery
 * retries allowed per request (shared across replayed-thinking probe and
 * unexplained-400 optional-feature stripping).
 */
export const MAX_UNEXPLAINED_400_422_RETRIES = 2

/**
 * Official 2.1.347 (#585): providers eligible for unexplained 400 recovery
 * (gateways / custom proxy base URLs, Bedrock, Vertex, and Foundry).
 */
export function isUnexplained400EligibleProvider(
  provider: ReturnType<typeof getAPIProvider> = getAPIProvider(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (
    provider === 'gateway' ||
    provider === 'bedrock' ||
    provider === 'vertex' ||
    provider === 'foundry'
  ) {
    return true
  }
  if (provider === 'firstParty') {
    return !isFirstPartyAnthropicBaseUrl(env)
  }
  return false
}

export type Unexplained400RetryPhase =
  | 'none'
  | 'retried_once'
  | 'disabled_optional_features'

export type Unexplained400RecoveryDecision =
  | 'none'
  | 'retry_once'
  | 'disable_optional_features'

/**
 * Official 2.1.347 (#585): decide recovery for an unexplained HTTP 400 error
 * behind gateways or on Bedrock, Vertex, and Foundry:
 *   1. First occurrence -> retry once (`'retry_once'`)
 *   2. Second occurrence -> turn off optional API features until `/clear`
 *      (`'disable_optional_features'`)
 *   3. Already disabled or ineligible -> `'none'`
 */
export function decideUnexplained400Recovery(opts: {
  error: unknown
  provider?: ReturnType<typeof getAPIProvider>
  phase?: Unexplained400RetryPhase
  optionalFeaturesAlreadyDisabled?: boolean
  hasOptionalApiFeatures?: boolean
  env?: NodeJS.ProcessEnv
}): Unexplained400RecoveryDecision {
  const {
    error,
    phase = 'none',
    optionalFeaturesAlreadyDisabled = false,
    hasOptionalApiFeatures = true,
  } = opts
  if (!(error instanceof APIError) || error.status !== 400) {
    return 'none'
  }
  if (!hasOptionalApiFeatures) {
    return 'none'
  }
  const provider = opts.provider ?? getAPIProvider()
  if (!isUnexplained400EligibleProvider(provider, opts.env)) {
    return 'none'
  }
  if (
    optionalFeaturesAlreadyDisabled ||
    phase === 'disabled_optional_features'
  ) {
    return 'none'
  }
  if (phase === 'none') {
    return 'retry_once'
  }
  return 'disable_optional_features'
}

/**
 * densable vi() — sticky mid-conv system / api_system cache demote when
 * stream create() fails with HTTP 400. Throws MidConvSystemRetryError so
 * withRetry retries with the rewritten body/betas, or rethrows createError.
 */
export function handleMidConvCreateError(
  createError: unknown,
  params: BetaMessageStreamParams,
  state: ApiRequestAdaptationState,
): never {
  if (createError instanceof APIError && createError.status === 400) {
    const roleRejected = isMidConvSystemRoleRejected(createError)
    if (state.midConvFallback && roleRejected) {
      state.messagesForAPI = state.midConvFallback()
      state.midConvFallback = null
      latchMidConvSystemRejected()
      // densable: p = p.filter o3; getAllModelBetas is memoized — clear so
      // subsequent turns re-run J8t against sticky reject.
      clearBetasCaches()
      state.betas = state.betas.filter(
        b => b !== MID_CONVERSATION_SYSTEM_BETA_HEADER,
      )
      logForDebugging(
        '[mid-conv-system] server rejected role:"system" — falling back to a body with no {role:"system"} turn, sticky-rejecting the beta until /clear or /compact',
        { level: 'warn' },
      )
      logEvent('tengu_mid_conv_system_fallback_retry', {
        per_turn_effort:
          false as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      throw new MidConvSystemRetryError('mid-conv-system')
    }
    // densable e9i: proxy rejected cache_control on api_system tail
    // only when we actually promoted cache_control onto a system message.
    const requestHasApiSystemCache =
      shouldCacheControlOnApiSystem() &&
      (
        params.messages as Array<{
          role?: string
          content?: unknown
        }>
      ).some(m => {
        if (m.role !== 'system' || !Array.isArray(m.content)) {
          return false
        }
        return (m.content as Array<Record<string, unknown>>).some(
          block =>
            block &&
            typeof block === 'object' &&
            'cache_control' in block &&
            block.cache_control != null,
        )
      })
    if (
      requestHasApiSystemCache &&
      isApiSystemCacheControlRejected(createError)
    ) {
      latchMidConvCachePromotionRejected()
      logForDebugging(
        '[mid-conv-system] proxy rejected cache_control on the api_system tail — demoting the breakpoint to the trailing message for this conversation',
        { level: 'warn' },
      )
      logEvent('tengu_mid_conv_system_fallback_retry', {
        per_turn_effort:
          false as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      throw new MidConvSystemRetryError('api-system-cache-demote')
    }
  }
  throw createError
}

/**
 * Official 2.1.345 (#310) + 2.1.341 (#203): Explicit in-band placeholder and
 * visible system notice whenever an API refusal removes an image or document,
 * while preserving all non-rejected valid image blocks.
 */
export const MEDIA_HIDDEN_IN_BAND_PLACEHOLDER =
  '[This message had one more image. It was in this chat until it was hidden from you, which a later note reports.]'

export type MediaStrippedNoticePayload = {
  refusedImages: number
  withdrawnImages: number
  refusedDocuments: number
}

export function formatMediaStrippedSystemNotice(
  payload: MediaStrippedNoticePayload,
): string | null {
  const totalImages = payload.refusedImages + payload.withdrawnImages
  const totalDocs = payload.refusedDocuments
  if (totalImages <= 0 && totalDocs <= 0) return null
  const parts: string[] = []
  if (totalImages > 0) {
    parts.push(totalImages === 1 ? '1 image' : `${totalImages} images`)
  }
  if (totalDocs > 0) {
    parts.push(totalDocs === 1 ? '1 document' : `${totalDocs} documents`)
  }
  return `Removed ${parts.join(' and ')} from the conversation because the API refused the media block(s).`
}

export function preserveValidImagesWhenStripping<
  T extends { type?: string; source?: unknown },
>(
  blocks: readonly T[],
  rejectedIndices: ReadonlySet<number>,
): Array<T | { type: 'text'; text: string }> {
  return blocks.map((block, idx) => {
    if (
      rejectedIndices.has(idx) &&
      (block.type === 'image' || block.type === 'document')
    ) {
      return {
        type: 'text' as const,
        text: MEDIA_HIDDEN_IN_BAND_PLACEHOLDER,
      }
    }
    return block
  })
}

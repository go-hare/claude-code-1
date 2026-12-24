import { feature } from 'bun:bundle'
import type { Message } from 'src/types/message.js'
import type { ToolUseContext } from '../../Tool.js'
import { getPlanFilePath, getPlan } from '../plans.js'
import {
  hasExitedPlanModeInSession,
  setHasExitedPlanMode,
  needsPlanModeExitAttachment,
  setNeedsPlanModeExitAttachment,
  needsAutoModeExitAttachment,
  setNeedsAutoModeExitAttachment,
  getLastEmittedDate,
  setLastEmittedDate,
  getKairosActive,
  getIsNonInteractiveSession,
  getCurrentTurnTokenBudget,
  getTurnOutputTokens,
  getTotalOutputTokens,
  getTotalCostUSD,
  getSdkBetas,
} from '../../bootstrap/state.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import { getLocalISODate } from '../../constants/common.js'
import { hasUltrathinkKeyword, isUltrathinkEnabled } from '../thinking.js'
import {
  shouldInjectPastedContentReminder,
  formatPastedContentOpenTag,
  PASTED_CONTENT_SYSTEM_REMINDER,
} from '../../history.js'
import { getMessagesAfterCompactBoundary } from '../messages.js'
import { formatCloudUserPromptSubmitBlockError } from '../hooks/hookErrorDisplay.js'
import { getSettings_DEPRECATED } from '../settings/settings.js'
import {
  collectAutoModeBlockRules,
  formatAutoModeBlockRulesSection,
} from '../permissions/autoModeBlockRules.js'
import { getOutputStyleConfig } from '../../constants/outputStyles.js'
import { isEnvTruthy } from '../envUtils.js'
import {
  getEffectiveContextWindowSize,
  isAutoCompactEnabled,
} from '../../services/compact/autoCompact.js'
import {
  tokenCountFromLastAPIResponse,
  tokenCountWithEstimation,
} from '../tokens.js'
import {
  getTotalTokensReminderMode,
  buildTotalTokensReminderAttachments,
} from '../totalTokensReminder.js'
import { isHumanTurn } from '../messagePredicates.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { getContextWindowForModel } from '../context.js'
import { hasToolResultContent, maskPickedRefs } from './shared.js'
import {
  type Attachment,
  PLAN_MODE_ATTACHMENT_CONFIG,
  AUTO_MODE_ATTACHMENT_CONFIG,
  ULTRA_EFFORT_CONFIG,
} from './types.js'

import { isTokenUsageAttachmentEnabled } from '../residualFinalEnvGates.js'
const autoModeStateModule = feature('TRANSCRIPT_CLASSIFIER')
  ? (require('../permissions/autoModeState.js') as typeof import('../permissions/autoModeState.js'))
  : null

const sessionTranscriptModule = feature('KAIROS')
  ? (require('../../services/sessionTranscript/sessionTranscript.js') as typeof import('../../services/sessionTranscript/sessionTranscript.js'))
  : null

function getPlanModeAttachmentTurnCount(messages: Message[]): {
  turnCount: number
  foundPlanModeAttachment: boolean
} {
  let turnsSinceLastAttachment = 0
  let foundPlanModeAttachment = false

  // Iterate backwards to find most recent plan_mode attachment.
  // Count HUMAN turns (non-meta, non-tool-result user messages), not assistant
  // messages — the tool loop in query.ts calls getAttachmentMessages on every
  // tool round, so counting assistant messages would fire the reminder every
  // 5 tool calls instead of every 5 human turns.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]

    if (
      message?.type === 'user' &&
      !message.isMeta &&
      !hasToolResultContent(message.message!.content)
    ) {
      turnsSinceLastAttachment++
    } else if (
      message?.type === 'attachment' &&
      (message.attachment!.type === 'plan_mode' ||
        message.attachment!.type === 'plan_mode_reentry')
    ) {
      foundPlanModeAttachment = true
      break
    }
  }

  return { turnCount: turnsSinceLastAttachment, foundPlanModeAttachment }
}

/**
 * Count plan_mode attachments since the last plan_mode_exit (or from start if no exit).
 * This ensures the full/sparse cycle resets when re-entering plan mode.
 */
function countPlanModeAttachmentsSinceLastExit(messages: Message[]): number {
  let count = 0
  // Iterate backwards - if we hit a plan_mode_exit, stop counting
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message?.type === 'attachment') {
      if (message.attachment!.type === 'plan_mode_exit') {
        break // Stop counting at the last exit
      }
      if (message.attachment!.type === 'plan_mode') {
        count++
      }
    }
  }
  return count
}

export async function getPlanModeAttachments(
  messages: Message[] | undefined,
  toolUseContext: ToolUseContext,
): Promise<Attachment[]> {
  const appState = toolUseContext.getAppState()
  const permissionContext = appState.toolPermissionContext
  if (permissionContext.mode !== 'plan') {
    return []
  }

  // Check if we should attach based on turn count (except for first turn)
  if (messages && messages.length > 0) {
    const { turnCount, foundPlanModeAttachment } =
      getPlanModeAttachmentTurnCount(messages)
    // Only throttle if we've already sent a plan_mode attachment before
    // On first turn in plan mode, always attach
    if (
      foundPlanModeAttachment &&
      turnCount < PLAN_MODE_ATTACHMENT_CONFIG.TURNS_BETWEEN_ATTACHMENTS
    ) {
      return []
    }
  }

  const planFilePath = getPlanFilePath(toolUseContext.agentId)
  const existingPlan = getPlan(toolUseContext.agentId)

  const attachments: Attachment[] = []

  // Check for re-entry: flag is set AND plan file exists
  if (hasExitedPlanModeInSession() && existingPlan !== null) {
    attachments.push({ type: 'plan_mode_reentry', planFilePath })
    setHasExitedPlanMode(false) // Clear flag - one-time guidance
  }

  // Determine if this should be a full or sparse reminder
  // Full reminder on 1st, 6th, 11th... (every Nth attachment)
  const attachmentCount =
    countPlanModeAttachmentsSinceLastExit(messages ?? []) + 1
  const reminderType: 'full' | 'sparse' =
    attachmentCount %
      PLAN_MODE_ATTACHMENT_CONFIG.FULL_REMINDER_EVERY_N_ATTACHMENTS ===
    1
      ? 'full'
      : 'sparse'

  // Always add the main plan_mode attachment
  attachments.push({
    type: 'plan_mode',
    reminderType,
    isSubAgent: !!toolUseContext.agentId,
    planFilePath,
    planExists: existingPlan !== null,
  })

  return attachments
}

/**
 * Returns a plan_mode_exit attachment if we just exited plan mode.
 * This is a one-time notification to tell the model it's no longer in plan mode.
 */
export async function getPlanModeExitAttachment(
  toolUseContext: ToolUseContext,
): Promise<Attachment[]> {
  // Only trigger if the flag is set (we just exited plan mode)
  if (!needsPlanModeExitAttachment()) {
    return []
  }

  const appState = toolUseContext.getAppState()
  if (appState.toolPermissionContext.mode === 'plan') {
    setNeedsPlanModeExitAttachment(false)
    return []
  }

  // Clear the flag - this is a one-time notification
  setNeedsPlanModeExitAttachment(false)

  const planFilePath = getPlanFilePath(toolUseContext.agentId)
  const planExists = getPlan(toolUseContext.agentId) !== null

  // Note: skill discovery does NOT fire on plan exit. By the time the plan is
  // written, it's too late — the model should have had relevant skills WHILE
  // planning. The user_message signal already fires on the request that
  // triggers planning ("plan how to deploy this"), which is the right moment.
  return [{ type: 'plan_mode_exit', planFilePath, planExists }]
}

function getAutoModeAttachmentTurnCount(messages: Message[]): {
  turnCount: number
  foundAutoModeAttachment: boolean
} {
  let turnsSinceLastAttachment = 0
  let foundAutoModeAttachment = false

  // Iterate backwards to find most recent auto_mode attachment.
  // Count HUMAN turns (non-meta, non-tool-result user messages), not assistant
  // messages — the tool loop in query.ts calls getAttachmentMessages on every
  // tool round, so a single human turn with 100 tool calls would fire ~20
  // reminders if we counted assistant messages. Auto mode's target use case is
  // long agentic sessions, where this accumulated 60-105× per session.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]

    if (
      message?.type === 'user' &&
      !message.isMeta &&
      !hasToolResultContent(message.message!.content)
    ) {
      turnsSinceLastAttachment++
    } else if (
      message?.type === 'attachment' &&
      message.attachment!.type === 'auto_mode'
    ) {
      foundAutoModeAttachment = true
      break
    } else if (
      message?.type === 'attachment' &&
      message.attachment!.type === 'auto_mode_exit'
    ) {
      // Exit resets the throttle — treat as if no prior attachment exists
      break
    }
  }

  return { turnCount: turnsSinceLastAttachment, foundAutoModeAttachment }
}

/**
 * Count auto_mode attachments since the last auto_mode_exit (or from start if no exit).
 * This ensures the full/sparse cycle resets when re-entering auto mode.
 */
function countAutoModeAttachmentsSinceLastExit(messages: Message[]): number {
  let count = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message?.type === 'attachment') {
      if (message.attachment!.type === 'auto_mode_exit') {
        break
      }
      if (message.attachment!.type === 'auto_mode') {
        count++
      }
    }
  }
  return count
}

export async function getAutoModeAttachments(
  messages: Message[] | undefined,
  toolUseContext: ToolUseContext,
): Promise<Attachment[]> {
  const appState = toolUseContext.getAppState()
  const permissionContext = appState.toolPermissionContext
  const inAuto = permissionContext.mode === 'auto'
  const inPlanWithAuto =
    permissionContext.mode === 'plan' &&
    (autoModeStateModule?.isAutoModeActive() ?? false)
  if (!inAuto && !inPlanWithAuto) {
    return []
  }

  // Check if we should attach based on turn count (except for first turn)
  if (messages && messages.length > 0) {
    const { turnCount, foundAutoModeAttachment } =
      getAutoModeAttachmentTurnCount(messages)
    // Only throttle if we've already sent an auto_mode attachment before
    // On first turn in auto mode, always attach
    if (
      foundAutoModeAttachment &&
      turnCount < AUTO_MODE_ATTACHMENT_CONFIG.TURNS_BETWEEN_ATTACHMENTS
    ) {
      return []
    }
  }

  // Determine if this should be a full or sparse reminder
  const attachmentCount =
    countAutoModeAttachmentsSinceLastExit(messages ?? []) + 1
  const reminderType: 'full' | 'sparse' =
    attachmentCount %
      AUTO_MODE_ATTACHMENT_CONFIG.FULL_REMINDER_EVERY_N_ATTACHMENTS ===
    1
      ? 'full'
      : 'sparse'

  // Official 2.1.353 (#243): include configured block rules (`permissions.deny`,
  // `autoMode.soft_deny`, `autoMode.hard_deny`) in auto mode on every provider.
  const blockRulesSection =
    reminderType === 'full'
      ? (formatAutoModeBlockRulesSection(
          collectAutoModeBlockRules(permissionContext),
        ) ?? undefined)
      : undefined

  return [
    {
      type: 'auto_mode',
      reminderType,
      ...(blockRulesSection ? { blockRulesSection } : {}),
    },
  ]
}

/**
 * Returns an auto_mode_exit attachment if we just exited auto mode.
 * This is a one-time notification to tell the model it's no longer in auto mode.
 */
export async function getAutoModeExitAttachment(
  toolUseContext: ToolUseContext,
): Promise<Attachment[]> {
  if (!needsAutoModeExitAttachment()) {
    return []
  }

  const appState = toolUseContext.getAppState()
  // Suppress when auto is still active — covers both mode==='auto' and
  // plan-with-auto-active (where mode==='plan' but classifier runs).
  if (
    appState.toolPermissionContext.mode === 'auto' ||
    (autoModeStateModule?.isAutoModeActive() ?? false)
  ) {
    setNeedsAutoModeExitAttachment(false)
    return []
  }

  setNeedsAutoModeExitAttachment(false)
  return [{ type: 'auto_mode_exit' }]
}

/**
 * densable p2y(preExpansionInput) — ultracode keyword turn opt-in.
 * Emits workflow_keyword_request when human-typed prompt contains the word
 * "ultracode" (pSs word-boundary, quote/path skip) and VBn + FE gates pass.
 */
export function getWorkflowKeywordAttachments(
  input: string | null,
  opts: {
    isHumanTypedPrompt: boolean
    preExpansionInput?: string
    suppressWorkflowKeyword?: boolean
  },
): Attachment[] {
  if (!opts.isHumanTypedPrompt || opts.suppressWorkflowKeyword) {
    return []
  }
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { isWorkflowFeatureEnabled, isWorkflowKeywordTriggerEnabled } =
      require('../workflowDisableGate.js') as typeof import('../workflowDisableGate.js')
    const { getInitialSettings } =
      require('../settings/settings.js') as typeof import('../settings/settings.js')
    const { hasUltracodeKeyword } =
      require('../workflowKeyword.js') as typeof import('../workflowKeyword.js')
    /* eslint-enable @typescript-eslint/no-require-imports */

    const settings = getInitialSettings()
    // densable FE: workflows feature enabled (env/GB/settings.enableWorkflows).
    if (
      !isWorkflowFeatureEnabled(process.env, {
        settingsDisableWorkflows: settings.disableWorkflows,
        enableWorkflows: settings.enableWorkflows,
      })
    ) {
      return []
    }
    // densable VBn: workflowKeywordTriggerEnabled default true.
    if (
      !isWorkflowKeywordTriggerEnabled(settings.workflowKeywordTriggerEnabled)
    ) {
      return []
    }
    const rawText = opts.preExpansionInput ?? input
    const text = rawText ? maskPickedRefs(rawText) : rawText
    if (!text || !hasUltracodeKeyword(text)) {
      return []
    }
    logEvent(
      'tengu_workflow_keyword',
      {} as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    )
    return [{ type: 'workflow_keyword_request' }]
  } catch {
    return []
  }
}

/**
 * densable f2y(messages, toolUseContext) — ultracode session reminders.
 *
 * Active (Dee-shaped via isUltracodeModeActive):
 *   - no prior ultra_effort_enter since last exit → full enter
 *   - ≥ TURNS_BETWEEN_MAINTENANCE human turns since last enter → sparse enter
 * Inactive but last attachment was enter → exit
 *
 * Wire effort is catalog-driven (not hard-coded xhigh); the reminder text
 * only steers Workflow orchestration.
 */
export function getUltraEffortAttachments(
  messages: Message[] | undefined,
  toolUseContext: ToolUseContext,
): Attachment[] {
  // Lazy require avoids static cycle risk (effort ↔ attachments via messages).
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { isUltracodeModeActive, pdSessionEffort } =
    require('../effort.js') as typeof import('../effort.js')
  /* eslint-enable @typescript-eslint/no-require-imports */

  const appState = toolUseContext.getAppState()
  const model = toolUseContext.options.mainLoopModel
  const active = isUltracodeModeActive(
    model,
    pdSessionEffort(appState, model),
    appState.ultracode,
  )

  let last: 'none' | 'enter' | 'exit' = 'none'
  let humanTurnsSince = 0
  if (messages && messages.length > 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (message === undefined) continue
      if (message.type === 'attachment') {
        const t = message.attachment?.type
        if (t === 'ultra_effort_enter') {
          last = 'enter'
          break
        }
        if (t === 'ultra_effort_exit') {
          last = 'exit'
          break
        }
      } else if (
        message.type === 'user' &&
        !message.isMeta &&
        !hasToolResultContent(message.message?.content)
      ) {
        humanTurnsSince++
      }
    }
  }

  if (active) {
    if (last !== 'enter') {
      logEvent('tengu_ultra_effort', {
        is_enter: true,
        is_full: true,
      } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
      return [{ type: 'ultra_effort_enter', reminderType: 'full' }]
    }
    if (humanTurnsSince >= ULTRA_EFFORT_CONFIG.TURNS_BETWEEN_MAINTENANCE) {
      logEvent('tengu_ultra_effort', {
        is_enter: true,
        is_full: false,
      } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
      return [{ type: 'ultra_effort_enter', reminderType: 'sparse' }]
    }
    return []
  }

  if (last === 'enter') {
    logEvent('tengu_ultra_effort', {
      is_enter: false,
    } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
    return [{ type: 'ultra_effort_exit' }]
  }
  return []
}

/**
 * Detects when the local date has changed since the last turn (user coding
 * past midnight) and emits an attachment to notify the model.
 *
 * The date_change attachment is appended at the tail of the conversation,
 * so the model learns the new date without mutating the cached prefix.
 * messages[0] (from getUserContext → prependUserContext) intentionally
 * keeps the stale date — clearing that cache would regenerate the prefix
 * and turn the entire conversation into cache_creation on the next turn
 * (~920K effective tokens per midnight crossing per overnight session).
 *
 * Exported for testing — regression guard for the cache-clear removal.
 */
export function getDateChangeAttachments(
  messages: Message[] | undefined,
): Attachment[] {
  const currentDate = getLocalISODate()
  const lastDate = getLastEmittedDate()

  if (lastDate === null) {
    // First turn — just record, no attachment needed
    setLastEmittedDate(currentDate)
    return []
  }

  if (currentDate === lastDate) {
    return []
  }

  setLastEmittedDate(currentDate)

  // Assistant mode: flush yesterday's transcript to the per-day file so
  // the /dream skill (1–5am local) finds it even if no compaction fires
  // today. Fire-and-forget; writeSessionTranscriptSegment buckets by
  // message timestamp so a multi-day gap flushes each day correctly.
  if (feature('KAIROS')) {
    if (getKairosActive() && messages !== undefined) {
      sessionTranscriptModule?.flushOnDateChange(messages, currentDate)
    }
  }

  return [{ type: 'date_change', newDate: currentDate }]
}

/**
 * Gold `BN` (#1287): strip `@[...]` mention tokens before ultrathink detection.
 */
function stripAtMentionTokens(text: string): string {
  return maskPickedRefs(text).replace(/@\[[^\]]*\]/g, '')
}

/**
 * Gold `Nqo` (#1287) + Official 2.1.328 #674: strip
 * `<pasted_content id="...">...</pasted_content id="...">` (and plain closing) blocks.
 */
function stripPastedContentBlocks(text: string): string {
  return text
    .replace(/<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\b[^>]*>/g, '')
    .trim()
}

/**
 * Gold `Aoo` (#1287): typed-only ultrathink detection.
 * Live composer Enter checks `preExpansionInput` (paste-safe).
 * Local stdin checks that `ultrathink` remains outside `@[...]` and `<pasted_content>`.
 */
export function isTypedUltrathinkPrompt({
  composerEnter,
  preExpansionInput,
  localStdinOrigin,
  input,
}: {
  composerEnter?: unknown
  preExpansionInput?: string
  localStdinOrigin?: boolean
  input: string | null
}): boolean {
  const { isComposerEnter } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../processUserInput/composerEnter.js') as typeof import('../processUserInput/composerEnter.js')
  if (isComposerEnter(composerEnter)) {
    return (
      preExpansionInput !== undefined &&
      hasUltrathinkKeyword(stripAtMentionTokens(preExpansionInput))
    )
  }
  if (!localStdinOrigin || !input) {
    return false
  }
  const countMatches = (s: string) => s.match(/\bultrathink\b/gi)?.length ?? 0
  const total = countMatches(input)
  const fromMentions = Math.max(
    0,
    total - countMatches(stripAtMentionTokens(input)),
  )
  const fromPasted = Math.max(
    0,
    total - countMatches(stripPastedContentBlocks(input)),
  )
  return (
    total - fromMentions - fromPasted > 0 &&
    hasUltrathinkKeyword(
      stripAtMentionTokens(stripPastedContentBlocks(input)),
    ) &&
    hasUltrathinkKeyword(stripPastedContentBlocks(stripAtMentionTokens(input)))
  )
}

/**
 * Official 2.1.347 (#568): Resolve the effort level used by `ultrathink` for
 * `model`. Allows `xhigh` on Bedrock, Google Cloud (Vertex), Claude apps
 * gateway, and first-party whenever the model supports `xhigh`.
 */
export function resolveUltrathinkEffortLevel(model?: string): 'high' | 'xhigh' {
  if (model) {
    const { modelSupportsXhighEffort } =
      // Lazy require avoids static cycle risk (effort ↔ attachments via messages).
      require('../effort.js') as typeof import('../effort.js')
    if (modelSupportsXhighEffort(model)) {
      return 'xhigh'
    }
  }
  return 'high'
}

export function getUltrathinkEffortAttachment(
  input: string | null,
  model?: string,
  options?: {
    composerEnter?: unknown
    preExpansionInput?: string
    localStdinOrigin?: boolean
  },
): Attachment[] {
  if (!isUltrathinkEnabled() || !input) {
    return []
  }
  const maskedInput = maskPickedRefs(input)
  const maskedPreExpansion =
    options?.preExpansionInput !== undefined
      ? maskPickedRefs(options.preExpansionInput)
      : undefined
  const hasTypedSignal =
    options !== undefined &&
    (options.composerEnter !== undefined ||
      options.localStdinOrigin !== undefined ||
      options.preExpansionInput !== undefined)
  const matched = hasTypedSignal
    ? isTypedUltrathinkPrompt({
        composerEnter: options.composerEnter,
        preExpansionInput: maskedPreExpansion,
        localStdinOrigin: options.localStdinOrigin,
        input: maskedInput,
      })
    : hasUltrathinkKeyword(maskedInput)
  if (!matched) {
    return []
  }
  logEvent('tengu_ultrathink', {})
  const level = resolveUltrathinkEffortLevel(model)
  return [{ type: 'ultrathink_effort', level }]
}

export function getCriticalSystemReminderAttachment(
  toolUseContext: ToolUseContext,
): Attachment[] {
  const reminder = toolUseContext.criticalSystemReminder_EXPERIMENTAL
  if (!reminder) {
    return []
  }
  return [{ type: 'critical_system_reminder', content: reminder }]
}

/**
 * Official 2.1.328 #674 (`Lp`): inject the `<pasted_content>` system reminder
 * once when a turn contains session-tagged `<pasted_content id="...">` blocks
 * and `shouldInjectPastedContentReminder()` is active (default ON on 3P
 * providers or with telemetry/feature flags off).
 */
export function getPastedContentNoteAttachment(
  input: string | null,
  messages: readonly Message[],
): Attachment[] {
  if (!shouldInjectPastedContentReminder()) {
    return []
  }
  const openTag = formatPastedContentOpenTag()
  const recentMessages = getMessagesAfterCompactBoundary(messages as Message[])
  let hasPastedBlock = typeof input === 'string' && input.includes(openTag)
  for (const msg of recentMessages) {
    if (
      msg.type === 'attachment' &&
      msg.attachment?.type === 'critical_system_reminder' &&
      msg.attachment.content === PASTED_CONTENT_SYSTEM_REMINDER
    ) {
      return []
    }
    if (!hasPastedBlock && msg.type === 'user') {
      const content = msg.message?.content
      if (typeof content === 'string') {
        if (content.includes(openTag)) hasPastedBlock = true
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (
            block &&
            typeof block === 'object' &&
            'type' in block &&
            block.type === 'text' &&
            'text' in block &&
            typeof block.text === 'string' &&
            block.text.includes(openTag)
          ) {
            hasPastedBlock = true
            break
          }
        }
      }
    }
  }
  if (!hasPastedBlock) {
    return []
  }
  return [
    {
      type: 'critical_system_reminder',
      content: PASTED_CONTENT_SYSTEM_REMINDER,
    },
  ]
}

/**
 * Official 2.1.327 #431: format a clear user-facing error when a mid-turn
 * cloud message is blocked by a `UserPromptSubmit` hook.
 */
export function formatMidTurnCloudUserPromptSubmitBlock(
  blockingError: string | undefined,
): string {
  return formatCloudUserPromptSubmitBlockError(blockingError)
}

/**
 * densable tmr (@190637700) — non-default style → {type:output_style, style, turnReminder?}
 * Prefers waitingTurnReminder when background tasks are running on the main thread.
 */
export async function getOutputStyleAttachment(
  toolUseContext?: ToolUseContext,
): Promise<Attachment[]> {
  const settings = getSettings_DEPRECATED()
  const outputStyle = settings?.outputStyle || 'default'

  // Only show for non-default styles
  if (outputStyle === 'default') {
    return []
  }

  const config = await getOutputStyleConfig()
  if (!config) {
    return []
  }

  const waitingTurnReminder = (config as { waitingTurnReminder?: string })
    .waitingTurnReminder
  let useWaitingReminder = false
  if (
    waitingTurnReminder !== undefined &&
    toolUseContext !== undefined &&
    toolUseContext.agentId === undefined
  ) {
    const isInteractive = !getIsNonInteractiveSession()
    const tasksMap =
      (
        toolUseContext as {
          taskRegistry?: { all?: () => Record<string, unknown> }
        }
      ).taskRegistry?.all?.() ??
      toolUseContext.getAppState?.()?.tasks ??
      {}
    useWaitingReminder = Object.values(tasksMap).some(t => {
      if (!t || typeof t !== 'object') return false
      const task = t as Record<string, unknown>
      if (task.status !== 'running' || task.toolUseId === undefined) {
        return false
      }
      if ('agentId' in task && task.agentId !== undefined) {
        return false
      }
      return (
        task.type === 'local_agent' ||
        (isInteractive &&
          task.type === 'local_bash' &&
          task.isBackgrounded === true)
      )
    })
  }

  // densable s3T: style is catalog `r.name`, not the settings key
  return [
    {
      type: 'output_style',
      style: config.name,
      turnReminder: useWaitingReminder
        ? waitingTurnReminder
        : config.turnReminder,
    },
  ]
}

export function getTokenUsageAttachment(
  messages: Message[],
  model: string,
): Attachment[] {
  // Official ENABLE_TOKEN_USAGE_ATTACHMENT densable.
  let tokenUsageAttachmentEnabled = isTokenUsageAttachmentEnabled()
  if (!tokenUsageAttachmentEnabled) {
    return []
  }

  const contextWindow = getEffectiveContextWindowSize(model)
  const usedTokens = tokenCountFromLastAPIResponse(messages)

  return [
    {
      type: 'token_usage',
      used: usedTokens,
      total: contextWindow,
      remaining: contextWindow - usedTokens,
    },
  ]
}

/**
 * Official EFy — totalTokensReminder attachment after tool-result batches.
 * After-user-turn re-anchor is available via buildTotalTokensReminderAttachments
 * when callers pass reanchor=true (REPL user-turn path).
 */
export function getTotalTokensReminderAttachment(
  messages: Message[],
  model: string,
  agentId?: string,
): Attachment[] {
  if (getTotalTokensReminderMode() === 'off') return []
  const contextWindow = getEffectiveContextWindowSize(model)
  const usedTokens = tokenCountFromLastAPIResponse(messages)
  return buildTotalTokensReminderAttachments({
    sessionUsedTokens: usedTokens,
    contextWindowTokens: contextWindow,
    scopeId: agentId ?? 'main',
  })
}

export function getOutputTokenUsageAttachment(): Attachment[] {
  if (feature('TOKEN_BUDGET')) {
    const budget = getCurrentTurnTokenBudget()
    if (budget === null || budget <= 0) {
      return []
    }
    return [
      {
        type: 'output_token_usage',
        turn: getTurnOutputTokens(),
        session: getTotalOutputTokens(),
        budget,
      },
    ]
  }
  return []
}

export function getMaxBudgetUsdAttachment(maxBudgetUsd?: number): Attachment[] {
  if (maxBudgetUsd === undefined) {
    return []
  }

  const usedCost = getTotalCostUSD()
  const remainingBudget = maxBudgetUsd - usedCost

  return [
    {
      type: 'budget_usd',
      used: usedCost,
      total: maxBudgetUsd,
      remaining: remainingBudget,
    },
  ]
}

/**
 * Count human turns since plan mode exit (plan_mode_exit attachment).
 * Returns 0 if no plan_mode_exit attachment found.
 *
 * tool_result messages are type:'user' without isMeta, so filter by
 * toolUseResult to avoid counting them — otherwise the 10-turn reminder
 * interval fires every ~10 tool calls instead of ~10 human turns.
 */
function getVerifyPlanReminderTurnCount(messages: Message[]): number {
  let turnCount = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message && isHumanTurn(message)) {
      turnCount++
    }
    // Stop counting at plan_mode_exit attachment (marks when implementation started)
    if (
      message?.type === 'attachment' &&
      message.attachment!.type === 'plan_mode_exit'
    ) {
      return turnCount
    }
  }
  // No plan_mode_exit found
  return 0
}

function getCompactionReminderAttachment(
  messages: Message[],
  model: string,
): Attachment[] {
  if (!getFeatureValue_CACHED_MAY_BE_STALE('tengu_marble_fox', false)) {
    return []
  }

  if (!isAutoCompactEnabled()) {
    return []
  }

  const contextWindow = getContextWindowForModel(model, getSdkBetas())
  if (contextWindow < 1_000_000) {
    return []
  }

  const effectiveWindow = getEffectiveContextWindowSize(model)
  const usedTokens = tokenCountWithEstimation(messages)
  if (usedTokens < effectiveWindow * 0.25) {
    return []
  }

  return [{ type: 'compaction_reminder' }]
}

/**
 * Context-efficiency nudge. Injected after every N tokens of growth without
 * a snip. Pacing is handled entirely by shouldNudgeForSnips — the 10k
 * interval resets on prior nudges, snip markers, snip boundaries, and
 * compact boundaries.
 */
export function getContextEfficiencyAttachment(
  messages: Message[],
): Attachment[] {
  if (!feature('HISTORY_SNIP')) {
    return []
  }
  // Gate must match SnipTool.isEnabled() — don't nudge toward a tool that
  // isn't in the tool list. Lazy require keeps this file snip-string-free.
  const { isSnipRuntimeEnabled, shouldNudgeForSnips } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../services/compact/snipCompact.js') as typeof import('../../services/compact/snipCompact.js')
  if (!isSnipRuntimeEnabled()) {
    return []
  }

  if (!shouldNudgeForSnips(messages)) {
    return []
  }

  return [{ type: 'context_efficiency' }]
}

import { feature } from 'bun:bundle'
import {
  type QueuedCommand,
  getImagePasteIds,
  isValidImagePaste,
} from 'src/types/textInputTypes.js'
import type {
  ContentBlockParam,
  ImageBlockParam,
  Base64ImageSource,
} from '@anthropic-ai/sdk/resources/messages.mjs'
import {
  ImageResizeError,
  maybeResizeAndDownsampleImageBlock,
} from '../imageResizer.js'
import { logForDebugging } from '../debug.js'
import { logError } from '../log.js'
import { toError } from '../errors.js'
import { extractTextContent, isThinkingMessage } from '../messages.js'
import { type ToolUseContext, toolMatchesName } from '../../Tool.js'
import { randomUUID, type UUID } from 'crypto'
import type { MessageOrigin, Message } from 'src/types/message.js'
import type { PastedContent } from '../config.js'
import { isTodoReminderEnabled } from '../todoReminderMode.js'
import {
  TASK_CREATE_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
} from '../../constants/toolNames.js'
import { getSessionId } from '../../bootstrap/state.js'
import {
  isTodoV2Enabled,
  listTasks,
  getTaskListId,
  unassignTeammateTasks,
} from '../tasks.js'
import {
  generateTaskAttachments,
  applyTaskOffsetsAndEvictions,
} from '../task/framework.js'
import { getTaskOutputPath } from '../task/diskOutput.js'
import { formatCompletedSubagentCompactReminder } from '../../services/compact/compact.js'
import {
  checkForAsyncHookResponses,
  removeDeliveredAsyncHooks,
} from '../hooks/AsyncHookRegistry.js'
import { jsonStringify } from '../slowOperations.js'
import { isAgentSwarmsEnabled } from '../agentSwarmsEnabled.js'
import {
  getAgentName,
  getTeamName,
  isTeamLead,
  getAgentId,
} from '../teammate.js'
import { getViewedTeammateTask } from '../../state/selectors.js'
import {
  readUnreadMessages,
  isStructuredProtocolMessage,
  isIdleNotification,
  markMessagesAsReadByPredicate,
  isShutdownApproved,
} from '../teammateMailbox.js'
import { isInProcessTeammate } from '../teammateContext.js'
import {
  isShutdownFrameStale,
  removeTeammateFromTeamFile,
} from '../swarm/teamHelpers.js'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import {
  type Attachment,
  TODO_REMINDER_CONFIG,
  type AsyncHookResponseAttachment,
} from './types.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const BRIEF_TOOL_NAME: string | null =
  feature('KAIROS') || feature('KAIROS_BRIEF')
    ? (
        require('src/tools/BriefTool/prompt.js') as typeof import('src/tools/BriefTool/prompt.js')
      ).BRIEF_TOOL_NAME
    : null

const INLINE_NOTIFICATION_MODES = new Set(['prompt', 'task-notification'])

import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { isEnvTruthy } from '../envUtils.js'

/**
 * Official 2.1.332 (#104 `j7o` in `chunk-gd6s5pqh.js`):
 * Returns true when SDK / `claude -p` mid-turn messages should count as the
 * user's own (from Opus 4.8 on), defaulting to `true` even when feature flags
 * aren't fetched (e.g. on clouds or with telemetry off).
 */
export function isDeepTwilightEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const override = env.CLAUDE_CODE_DEEP_TWILIGHT
  if (override !== undefined && override !== '') {
    return isEnvTruthy(override)
  }
  return (
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_deep_twilight', true) !== false
  )
}

/**
 * Official 2.1.332 (#104 `kdr`): returns true for models from Opus 4.8 on
 * (including Opus 4.8+, Opus 5+, Sonnet 5+, Fable/Mythos 5+) where non-synthetic
 * mid-turn SDK / `claude -p` messages count as the user's.
 */
export function modelSupportsMidTurnUserAsHuman(
  model: string | undefined,
): boolean {
  if (!model) return false
  const lower = model.toLowerCase()
  const opusMatch = /claude-opus-(\d+)-(\d+)/.exec(lower)
  if (opusMatch) {
    const major = Number(opusMatch[1])
    const minor = Number(opusMatch[2])
    if (major > 4 || (major === 4 && minor >= 8)) return true
  }
  if (/claude-(?:opus|sonnet|fable|mythos)-[5-9]/.test(lower)) {
    return true
  }
  return false
}

export async function getQueuedCommandAttachments(
  queuedCommands: QueuedCommand[],
): Promise<Attachment[]> {
  if (!queuedCommands) {
    return []
  }
  // densable `t1e`/`Mpr`: poll-event commands become a poll_events attachment
  // prepended to prompt/task-notification queued_command rows.
  const { countRemainingWakePollEventsAfter } = await import(
    '../messageQueueManager.js'
  )
  const { synthesizePollEventsAttachment } = await import(
    '../printControlState.js'
  )
  const pollEvents = synthesizePollEventsAttachment(
    queuedCommands,
    countRemainingWakePollEventsAfter(queuedCommands),
  )
  // Include both 'prompt' and 'task-notification' commands as attachments.
  // During proactive agentic loops, task-notification commands would otherwise
  // stay in the queue permanently (useQueueProcessor can't run while a query
  // is active), causing hasCommandsInQueue() to return true and Sleep to
  // wake immediately with 0ms duration in an infinite loop.
  const filtered = queuedCommands.filter(_ =>
    INLINE_NOTIFICATION_MODES.has(_.mode),
  )
  const queued = await Promise.all(
    filtered.map(async _ => {
      // densable: ImageResizeError drops images for this queued command only,
      // keeps its text (I3 already degrades per-image; this is the outer net).
      let imageBlocks: ContentBlockParam[] = []
      try {
        imageBlocks = await buildImageContentBlocks(_.pastedContents)
      } catch (error) {
        if (error instanceof ImageResizeError) {
          logForDebugging(
            `getQueuedCommandAttachments: dropping images for one queued command, keeping its text: ${error.message}`,
            { level: 'error' },
          )
        } else {
          logError(toError(error))
        }
      }
      let prompt: string | Array<ContentBlockParam> = _.value
      if (imageBlocks.length > 0) {
        // Build content block array with text + images so the model sees them
        const textValue =
          typeof _.value === 'string'
            ? _.value
            : extractTextContent(_.value, '\n')
        prompt = [{ type: 'text' as const, text: textValue }, ...imageBlocks]
      }
      const hostsOwnTurn =
        _.mode === 'prompt' &&
        !_.isMeta &&
        _.origin === undefined &&
        isDeepTwilightEnabled()
      return {
        type: 'queued_command' as const,
        prompt,
        source_uuid: _.uuid,
        imagePasteIds: imageBlocks.some(b => b.type === 'image')
          ? getImagePasteIds(_.pastedContents)
          : undefined,
        commandMode: _.mode,
        origin: _.origin,
        isMeta: _.isMeta,
        ...(hostsOwnTurn ? { hostsOwnTurn: true } : {}),
        ...(_.taskDelivery !== undefined && { taskDelivery: _.taskDelivery }),
      }
    }),
  )
  return pollEvents ? [pollEvents, ...queued] : queued
}

export function getAgentPendingMessageAttachments(
  toolUseContext: ToolUseContext,
): Attachment[] {
  const agentId = toolUseContext.agentId
  if (!agentId) return []
  // densable Fxd/pts: Qeo → map {type:queued_command, prompt:n.text, origin, isMeta}
  const { drainPendingMessages } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../tasks/LocalAgentTask/LocalAgentTask.js') as typeof import('../../tasks/LocalAgentTask/LocalAgentTask.js')
  const drained = drainPendingMessages(
    agentId,
    toolUseContext.getAppState,
    toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState,
  )
  return drained.map(entry => ({
    type: 'queued_command' as const,
    prompt: entry.text,
    // densable Fxd: source_uuid:kvs.randomUUID() for sidechain dedup
    source_uuid: randomUUID() as UUID,
    // Prefer densable entry.origin; fall back to coordinator for legacy bare paths
    origin: (entry.origin ?? {
      kind: 'coordinator' as const,
    }) as unknown as MessageOrigin,
    isMeta: entry.isMeta,
  }))
}

async function buildImageContentBlocks(
  pastedContents: Record<number, PastedContent> | undefined,
): Promise<ContentBlockParam[]> {
  if (!pastedContents) {
    return []
  }
  const imageContents = Object.values(pastedContents).filter(isValidImagePaste)
  if (imageContents.length === 0) {
    return []
  }
  // densable I3: each image may degrade to a text placeholder; still include it.
  const results = await Promise.all(
    imageContents.map(async img => {
      const imageBlock: ImageBlockParam = {
        type: 'image',
        source: {
          type: 'base64',
          media_type: (img.mediaType ||
            'image/png') as Base64ImageSource['media_type'],
          data: img.content,
        },
      }
      const resized = await maybeResizeAndDownsampleImageBlock(imageBlock)
      return resized.block
    }),
  )
  return results
}

function getTodoReminderTurnCounts(messages: Message[]): {
  turnsSinceLastTodoWrite: number
  turnsSinceLastReminder: number
} {
  let lastTodoWriteIndex = -1
  let lastReminderIndex = -1
  let assistantTurnsSinceWrite = 0
  let assistantTurnsSinceReminder = 0

  // Iterate backwards to find most recent events
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]

    if (message?.type === 'assistant') {
      if (isThinkingMessage(message)) {
        // Skip thinking messages
        continue
      }

      // Check for TodoWrite usage BEFORE incrementing counter
      // (we don't want to count the TodoWrite message itself as "1 turn since write")
      if (
        lastTodoWriteIndex === -1 &&
        'message' in message &&
        Array.isArray(message.message?.content) &&
        message.message.content.some(
          block => block.type === 'tool_use' && block.name === 'TodoWrite',
        )
      ) {
        lastTodoWriteIndex = i
      }

      // Count assistant turns before finding events
      if (lastTodoWriteIndex === -1) assistantTurnsSinceWrite++
      if (lastReminderIndex === -1) assistantTurnsSinceReminder++
    } else if (
      lastReminderIndex === -1 &&
      message?.type === 'attachment' &&
      message.attachment!.type === 'todo_reminder'
    ) {
      lastReminderIndex = i
    }

    if (lastTodoWriteIndex !== -1 && lastReminderIndex !== -1) {
      break
    }
  }

  return {
    turnsSinceLastTodoWrite: assistantTurnsSinceWrite,
    turnsSinceLastReminder: assistantTurnsSinceReminder,
  }
}

export async function getTodoReminderAttachments(
  messages: Message[] | undefined,
  toolUseContext: ToolUseContext,
): Promise<Attachment[]> {
  // Official YDs — CLAUDE_CODE_TODO_REMINDER_MODE / tengu_soft_slate_nudge.
  if (!isTodoReminderEnabled()) {
    return []
  }
  // Skip if TodoWrite tool is not available
  if (
    !toolUseContext.options.tools.some(t =>
      toolMatchesName(t, TODO_WRITE_TOOL_NAME),
    )
  ) {
    return []
  }

  // When SendUserMessage is in the toolkit, it's the primary communication
  // channel and the model is always told to use it (#20467). TodoWrite
  // becomes a side channel — nudging the model about it conflicts with the
  // brief workflow. The tool itself stays available; this only gates the
  // "you haven't used it in a while" nag.
  if (
    BRIEF_TOOL_NAME &&
    toolUseContext.options.tools.some(t => toolMatchesName(t, BRIEF_TOOL_NAME))
  ) {
    return []
  }

  // Skip if no messages provided
  if (!messages || messages.length === 0) {
    return []
  }

  const { turnsSinceLastTodoWrite, turnsSinceLastReminder } =
    getTodoReminderTurnCounts(messages)

  // Check if we should show a reminder
  if (
    turnsSinceLastTodoWrite >= TODO_REMINDER_CONFIG.TURNS_SINCE_WRITE &&
    turnsSinceLastReminder >= TODO_REMINDER_CONFIG.TURNS_BETWEEN_REMINDERS
  ) {
    const todoKey = toolUseContext.agentId ?? getSessionId()
    const appState = toolUseContext.getAppState()
    const todos = appState.todos[todoKey] ?? []
    return [
      {
        type: 'todo_reminder',
        content: todos,
        itemCount: todos.length,
      },
    ]
  }

  return []
}

function getTaskReminderTurnCounts(messages: Message[]): {
  turnsSinceLastTaskManagement: number
  turnsSinceLastReminder: number
} {
  let lastTaskManagementIndex = -1
  let lastReminderIndex = -1
  let assistantTurnsSinceTaskManagement = 0
  let assistantTurnsSinceReminder = 0

  // Iterate backwards to find most recent events
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]

    if (message?.type === 'assistant') {
      if (isThinkingMessage(message)) {
        // Skip thinking messages
        continue
      }

      // Check for TaskCreate or TaskUpdate usage BEFORE incrementing counter
      if (
        lastTaskManagementIndex === -1 &&
        'message' in message &&
        Array.isArray(message.message?.content) &&
        message.message.content.some(
          block =>
            block.type === 'tool_use' &&
            (block.name === TASK_CREATE_TOOL_NAME ||
              block.name === TASK_UPDATE_TOOL_NAME),
        )
      ) {
        lastTaskManagementIndex = i
      }

      // Count assistant turns before finding events
      if (lastTaskManagementIndex === -1) assistantTurnsSinceTaskManagement++
      if (lastReminderIndex === -1) assistantTurnsSinceReminder++
    } else if (
      lastReminderIndex === -1 &&
      message?.type === 'attachment' &&
      message.attachment!.type === 'task_reminder'
    ) {
      lastReminderIndex = i
    }

    if (lastTaskManagementIndex !== -1 && lastReminderIndex !== -1) {
      break
    }
  }

  return {
    turnsSinceLastTaskManagement: assistantTurnsSinceTaskManagement,
    turnsSinceLastReminder: assistantTurnsSinceReminder,
  }
}

export async function getTaskReminderAttachments(
  messages: Message[] | undefined,
  toolUseContext: ToolUseContext,
): Promise<Attachment[]> {
  if (!isTodoV2Enabled()) {
    return []
  }

  // Skip for ant users
  if (process.env.USER_TYPE === 'ant') {
    return []
  }

  // When SendUserMessage is in the toolkit, it's the primary communication
  // channel and the model is always told to use it (#20467). TaskUpdate
  // becomes a side channel — nudging the model about it conflicts with the
  // brief workflow. The tool itself stays available; this only gates the nag.
  if (
    BRIEF_TOOL_NAME &&
    toolUseContext.options.tools.some(t => toolMatchesName(t, BRIEF_TOOL_NAME))
  ) {
    return []
  }

  // Skip if TaskUpdate tool is not available
  if (
    !toolUseContext.options.tools.some(t =>
      toolMatchesName(t, TASK_UPDATE_TOOL_NAME),
    )
  ) {
    return []
  }

  // Skip if no messages provided
  if (!messages || messages.length === 0) {
    return []
  }

  const { turnsSinceLastTaskManagement, turnsSinceLastReminder } =
    getTaskReminderTurnCounts(messages)

  // Check if we should show a reminder
  if (
    turnsSinceLastTaskManagement >= TODO_REMINDER_CONFIG.TURNS_SINCE_WRITE &&
    turnsSinceLastReminder >= TODO_REMINDER_CONFIG.TURNS_BETWEEN_REMINDERS
  ) {
    const tasks = await listTasks(getTaskListId())
    return [
      {
        type: 'task_reminder',
        content: tasks,
        itemCount: tasks.length,
      },
    ]
  }

  return []
}

/**
 * Get attachments for all unified tasks using the Task framework.
 * Replaces the old getBackgroundShellAttachments, getBackgroundRemoteSessionAttachments,
 * and getAsyncAgentAttachments functions.
 */
export async function getUnifiedTaskAttachments(
  toolUseContext: ToolUseContext,
): Promise<Attachment[]> {
  const appState = toolUseContext.getAppState()
  const { attachments, updatedTaskOffsets, evictedTaskIds } =
    await generateTaskAttachments(appState)

  applyTaskOffsetsAndEvictions(
    toolUseContext.setAppState,
    updatedTaskOffsets,
    evictedTaskIds,
  )

  // Convert TaskAttachment to Attachment format
  // Official 2.1.327 #482: enrich completed local_agent task_status attachments
  // with `formatCompletedSubagentCompactReminder` so post-compaction reminders
  // tell Claude how to read the output file or ask the agent via SendMessage.
  const tools = toolUseContext.options?.tools ?? []
  const canContinueAgent =
    tools.length === 0 || tools.some(tool => tool.name === 'SendMessage')
  return attachments.map(taskAttachment => {
    const outputFilePath = getTaskOutputPath(taskAttachment.taskId)
    const compactReminder =
      taskAttachment.taskType === 'local_agent' &&
      taskAttachment.status === 'completed'
        ? formatCompletedSubagentCompactReminder({
            taskId: taskAttachment.taskId,
            status: taskAttachment.status,
            outputFilePath,
            canContinueAgent,
          })
        : undefined
    const deltaSummary =
      compactReminder && !taskAttachment.deltaSummary?.includes(compactReminder)
        ? taskAttachment.deltaSummary
          ? `${taskAttachment.deltaSummary}\n${compactReminder}`
          : compactReminder
        : taskAttachment.deltaSummary
    return {
      type: 'task_status' as const,
      taskId: taskAttachment.taskId,
      taskType: taskAttachment.taskType,
      status: taskAttachment.status,
      description: taskAttachment.description,
      deltaSummary,
      outputFilePath,
      canContinueAgent,
    }
  })
}

function extractSessionStartResponseTexts(response: unknown): string[] {
  if (!response || typeof response !== 'object') return []
  const r = response as Record<string, unknown>
  const texts: string[] = []
  if (typeof r.systemMessage === 'string' && r.systemMessage) {
    texts.push(r.systemMessage)
  }
  const specific = r.hookSpecificOutput
  if (specific && typeof specific === 'object') {
    const addCtx = (specific as Record<string, unknown>).additionalContext
    if (typeof addCtx === 'string' && addCtx) {
      texts.push(addCtx)
    }
  }
  return texts
}

export function isDuplicateSessionStartHookResponse(
  candidate: {
    response: unknown
    command?: string
    pluginId?: string
  },
  priorAttachments: readonly Attachment[],
): boolean {
  const texts = extractSessionStartResponseTexts(candidate.response)
  if (texts.length === 0) return false
  for (let i = priorAttachments.length - 1; i >= 0; i--) {
    const att = priorAttachments[i]
    if (!att || !('hookEvent' in att) || att.hookEvent !== 'SessionStart') {
      continue
    }
    if (att.type === 'async_hook_response') {
      const sameSource =
        att.command === candidate.command && att.pluginId === candidate.pluginId
      if (att.command !== undefined && !sameSource) {
        continue
      }
      const priorTexts = extractSessionStartResponseTexts(att.response)
      if (priorTexts.length > 0) {
        return texts.every(t => priorTexts.includes(t))
      }
      if (sameSource && att.exitCode === 0) {
        return false
      }
    } else if (att.type === 'hook_additional_context') {
      const priorTexts = Array.isArray(att.content) ? att.content : []
      if (priorTexts.length > 0) {
        return texts.every(t => priorTexts.includes(t))
      }
    } else if (att.type === 'hook_success') {
      const priorTexts = att.content ? [att.content] : []
      if (priorTexts.length > 0) {
        return texts.every(t => priorTexts.includes(t))
      }
    }
  }
  return false
}

export async function getAsyncHookResponseAttachments(
  messages?: Message[],
): Promise<Attachment[]> {
  const responses = await checkForAsyncHookResponses()

  if (responses.length === 0) {
    return []
  }

  logForDebugging(
    `Hooks: getAsyncHookResponseAttachments found ${responses.length} responses`,
  )

  const priorAttachments: Attachment[] = responses.some(
    r => r.hookEvent === 'SessionStart',
  )
    ? (messages ?? []).flatMap(m =>
        m?.type === 'attachment' && m.attachment
          ? [m.attachment as Attachment]
          : [],
      )
    : []

  const attachments: Attachment[] = []
  for (const r of responses) {
    const {
      processId,
      response,
      hookName,
      hookEvent,
      toolName,
      pluginId,
      stdout,
      stderr,
      exitCode,
    } = r
    const command = (r as { command?: string }).command
    const hookFailed =
      (r as { hookFailed?: boolean }).hookFailed === true ||
      (typeof exitCode === 'number' && exitCode !== 0)
    if (
      hookEvent === 'SessionStart' &&
      isDuplicateSessionStartHookResponse(
        { response, command, pluginId },
        priorAttachments,
      )
    ) {
      logForDebugging(
        `Hooks: Not adding the output of ${processId} (${hookName}) to the conversation: Claude already sees the same text from an earlier SessionStart run`,
      )
      continue
    }
    logForDebugging(
      `Hooks: Creating attachment for ${processId} (${hookName}): ${jsonStringify(response)}`,
    )
    const attachment: AsyncHookResponseAttachment = {
      type: 'async_hook_response' as const,
      processId,
      hookName,
      hookEvent,
      toolName,
      ...(hookEvent === 'SessionStart' && { command, pluginId }),
      response,
      stdout,
      stderr,
      exitCode,
      ...(hookFailed ? { hookFailed: true } : {}),
    }
    attachments.push(attachment)
    priorAttachments.push(attachment)
  }

  // Remove delivered hooks from registry to prevent re-processing
  if (responses.length > 0) {
    const processIds = responses.map(r => r.processId)
    removeDeliveredAsyncHooks(processIds)
    logForDebugging(
      `Hooks: Removed ${processIds.length} delivered hooks from registry`,
    )
  }

  logForDebugging(
    `Hooks: getAsyncHookResponseAttachments found ${attachments.length} attachments`,
  )

  return attachments
}

/**
 * Get teammate mailbox attachments for agent swarm communication
 * Teammates are independent Claude Code sessions running in parallel (swarms),
 * not parent-child subagent relationships.
 *
 * This function checks two sources for messages:
 * 1. File-based mailbox (for messages that arrived between polls)
 * 2. AppState.inbox (for messages queued mid-turn by useInboxPoller)
 *
 * Messages from AppState.inbox are delivered mid-turn as attachments,
 * allowing teammates to receive messages without waiting for the turn to end.
 */
export async function getTeammateMailboxAttachments(
  toolUseContext: ToolUseContext,
): Promise<Attachment[]> {
  if (!isAgentSwarmsEnabled()) {
    return []
  }
  if (process.env.USER_TYPE !== 'ant') {
    return []
  }

  // Get AppState early to check for team lead status
  const appState = toolUseContext.getAppState()

  // Use agent name from helper (checks AsyncLocalStorage, then dynamicTeamContext)
  const envAgentName = getAgentName()

  // Get team name (checks AsyncLocalStorage, dynamicTeamContext, then AppState)
  const teamName = getTeamName(appState.teamContext)

  // Check if we're the team lead (uses shared logic from swarm utils)
  const teamLeadStatus = isTeamLead(appState.teamContext)

  // Check if viewing a teammate's transcript (for in-process teammates)
  const viewedTeammate = getViewedTeammateTask(appState)

  // Resolve agent name based on who we're VIEWING:
  // - If viewing a teammate, use THEIR name (to read from their mailbox)
  // - Otherwise use env var if set, or leader's name if we're the team lead
  let agentName = viewedTeammate?.identity.agentName ?? envAgentName
  if (!agentName && teamLeadStatus && appState.teamContext) {
    const leadAgentId = appState.teamContext.leadAgentId
    // Look up the lead's name from agents map (not the UUID)
    agentName = appState.teamContext.teammates[leadAgentId]?.name || 'team-lead'
  }

  logForDebugging(
    `[SwarmMailbox] getTeammateMailboxAttachments called: envAgentName=${envAgentName}, isTeamLead=${teamLeadStatus}, resolved agentName=${agentName}, teamName=${teamName}`,
  )

  // Only check inbox if running as an agent in a swarm or team lead
  if (!agentName) {
    logForDebugging(
      `[SwarmMailbox] Not checking inbox - not in a swarm or team lead`,
    )
    return []
  }

  logForDebugging(
    `[SwarmMailbox] Checking inbox for agent="${agentName}" team="${teamName || 'default'}"`,
  )

  // Check mailbox for unread messages (routes to in-process or file-based)
  // Filter out structured protocol messages (permission requests/responses, shutdown
  // messages, etc.) — these must be left unread for useInboxPoller to route to their
  // proper handlers (workerPermissions queue, sandbox queue, etc.). Without filtering,
  // attachment generation races with InboxPoller: whichever reads first marks all
  // messages as read, and if attachments wins, protocol messages get bundled as raw
  // LLM context text instead of being routed to their UI handlers.
  const allUnreadMessages = await readUnreadMessages(agentName, teamName)
  const unreadMessages = allUnreadMessages.filter(
    m => !isStructuredProtocolMessage(m.text),
  )
  logForDebugging(
    `[MailboxBridge] Found ${allUnreadMessages.length} unread message(s) for "${agentName}" (${allUnreadMessages.length - unreadMessages.length} structured protocol messages filtered out)`,
  )

  // Also check AppState.inbox for pending messages (queued mid-turn by useInboxPoller)
  // IMPORTANT: appState.inbox contains messages FROM teammates TO the leader.
  // Only show these when viewing the leader's transcript (not a teammate's).
  // When viewing a teammate, their messages come from the file-based mailbox above.
  // In-process teammates share AppState with the leader — appState.inbox contains
  // the LEADER's queued messages, not the teammate's. Skip it to prevent leakage
  // (including self-echo from broadcasts). Teammates receive messages exclusively
  // through their file-based mailbox + waitForNextPromptOrShutdown.
  // Note: viewedTeammate was already computed above for agentName resolution
  const pendingInboxMessages =
    viewedTeammate || isInProcessTeammate()
      ? [] // Viewing teammate or running as in-process teammate - don't show leader's inbox
      : appState.inbox.messages.filter(m => m.status === 'pending')
  logForDebugging(
    `[SwarmMailbox] Found ${pendingInboxMessages.length} pending message(s) in AppState.inbox`,
  )

  // Combine both sources of messages WITH DEDUPLICATION
  // The same message could exist in both file mailbox and AppState.inbox due to race conditions:
  // 1. getTeammateMailboxAttachments reads file -> finds message M
  // 2. InboxPoller reads same file -> queues M in AppState.inbox
  // 3. getTeammateMailboxAttachments reads AppState -> finds M again
  // We deduplicate using from+timestamp+text prefix as the key
  const seen = new Set<string>()
  let allMessages: Array<{
    from: string
    text: string
    timestamp: string
    color?: string
    summary?: string
  }> = []

  for (const m of [...unreadMessages, ...pendingInboxMessages]) {
    const key = `${m.from}|${m.timestamp}|${m.text.slice(0, 100)}`
    if (!seen.has(key)) {
      seen.add(key)
      allMessages.push({
        from: m.from,
        text: m.text,
        timestamp: m.timestamp,
        color: m.color,
        summary: m.summary,
      })
    }
  }

  // Collapse multiple idle notifications per agent — keep only the latest.
  // Single pass to parse, then filter without re-parsing.
  const idleAgentByIndex = new Map<number, string>()
  const latestIdleByAgent = new Map<string, number>()
  for (let i = 0; i < allMessages.length; i++) {
    const idle = isIdleNotification(allMessages[i]!.text)
    if (idle) {
      idleAgentByIndex.set(i, idle.from)
      latestIdleByAgent.set(idle.from, i)
    }
  }
  if (idleAgentByIndex.size > latestIdleByAgent.size) {
    const beforeCount = allMessages.length
    allMessages = allMessages.filter((_m, i) => {
      const agent = idleAgentByIndex.get(i)
      if (agent === undefined) return true
      return latestIdleByAgent.get(agent) === i
    })
    logForDebugging(
      `[SwarmMailbox] Collapsed ${beforeCount - allMessages.length} duplicate idle notification(s)`,
    )
  }

  if (allMessages.length === 0) {
    logForDebugging(`[SwarmMailbox] No messages to deliver, returning empty`)
    return []
  }

  logForDebugging(
    `[SwarmMailbox] Returning ${allMessages.length} message(s) as attachment for "${agentName}" (${unreadMessages.length} from file, ${pendingInboxMessages.length} from AppState, after dedup)`,
  )

  // Build the attachment BEFORE marking messages as processed
  // This prevents message loss if any operation below fails
  // densable: recipientIsLead drives jot peer midTurn:false framing
  const attachment: Attachment[] = [
    {
      type: 'teammate_mailbox',
      messages: allMessages,
      recipientIsLead: teamLeadStatus,
    },
  ]

  // Mark only non-structured mailbox messages as read after attachment is built.
  // Structured protocol messages stay unread for useInboxPoller to handle.
  if (unreadMessages.length > 0) {
    await markMessagesAsReadByPredicate(
      agentName,
      m => !isStructuredProtocolMessage(m.text),
      teamName,
    )
    logForDebugging(
      `[MailboxBridge] marked ${unreadMessages.length} non-structured message(s) as read for agent="${agentName}" team="${teamName || 'default'}"`,
    )
  }

  // Process shutdown_approved messages - remove teammates from team file
  // This mirrors what useInboxPoller does in interactive mode (lines 546-606)
  // In -p mode, useInboxPoller doesn't run, so we must handle this here
  if (teamLeadStatus && teamName) {
    for (const m of allMessages) {
      const shutdownApproval = isShutdownApproved(m.text)
      if (shutdownApproval && shutdownApproval.from === m.from) {
        const teammateToRemove = shutdownApproval.from

        // Find the teammate ID by name
        const teammateId = appState.teamContext?.teammates
          ? Object.entries(appState.teamContext.teammates).find(
              ([, t]) => t.name === teammateToRemove,
            )?.[0]
          : undefined

        if (teammateId) {
          // Official 2.1.331 `M2t`: ignore stale shutdown_approved from before respawn
          if (await isShutdownFrameStale(teamName, teammateId, m.timestamp)) {
            continue
          }
          logForDebugging(
            `[SwarmMailbox] Processing shutdown_approved from ${teammateToRemove}`,
          )

          // Remove from team file
          removeTeammateFromTeamFile(teamName, {
            agentId: teammateId,
            name: teammateToRemove,
          })
          logForDebugging(
            `[SwarmMailbox] Removed ${teammateToRemove} from team file`,
          )

          // Unassign tasks owned by this teammate
          await unassignTeammateTasks(
            teamName,
            teammateId,
            teammateToRemove,
            'shutdown',
          )

          // Remove from teamContext in AppState
          toolUseContext.setAppState(prev => {
            if (!prev.teamContext?.teammates) return prev
            if (!(teammateId in prev.teamContext.teammates)) return prev
            const { [teammateId]: _, ...remainingTeammates } =
              prev.teamContext.teammates
            return {
              ...prev,
              teamContext: {
                ...prev.teamContext,
                teammates: remainingTeammates,
              },
            }
          })
        }
      }
    }
  }

  // Mark AppState inbox messages as processed LAST, after attachment is built
  // This ensures messages aren't lost if earlier operations fail
  if (pendingInboxMessages.length > 0) {
    const pendingIds = new Set(pendingInboxMessages.map(m => m.id))
    toolUseContext.setAppState(prev => ({
      ...prev,
      inbox: {
        messages: prev.inbox.messages.map(m =>
          pendingIds.has(m.id) ? { ...m, status: 'processed' as const } : m,
        ),
      },
    }))
  }

  return attachment
}

/**
 * Get team context attachment for teammates in a swarm.
 * Only injected on the first turn to provide team coordination instructions.
 */
export function getTeamContextAttachment(messages: Message[]): Attachment[] {
  const teamName = getTeamName()
  const agentId = getAgentId()
  const agentName = getAgentName()

  // Only inject for teammates (not team lead or non-team sessions)
  if (!teamName || !agentId) {
    return []
  }

  // Only inject on first turn - check if there are no assistant messages yet
  const hasAssistantMessage = messages.some(m => m.type === 'assistant')
  if (hasAssistantMessage) {
    return []
  }

  const configDir = getClaudeConfigHomeDir()
  const teamConfigPath = `${configDir}/teams/${teamName}/config.json`
  const taskListPath = `${configDir}/tasks/${teamName}/`

  return [
    {
      type: 'team_context',
      agentId,
      agentName: agentName || agentId,
      teamName,
      teamConfigPath,
      taskListPath,
    },
  ]
}

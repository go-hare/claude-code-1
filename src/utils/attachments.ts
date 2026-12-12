import { createHash } from 'crypto'
import { feature } from 'bun:bundle'
import { type ToolUseContext, toolMatchesName } from '../Tool.js'
import type { IDESelection } from '../hooks/useIdeSelection.js'
import type { QueuedCommand } from 'src/types/textInputTypes.js'
import type { Message, AttachmentMessage } from 'src/types/message.js'
import type { QuerySource } from '../constants/querySource.js'
import { isEnvTruthy } from './envUtils.js'
import { createAbortController } from './abortController.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { SKILL_TOOL_NAME } from 'src/tools/SkillTool/constants.js'
import { getIsNonInteractiveSession, getSessionId } from '../bootstrap/state.js'
import { shouldSurfaceFailedMcpServers } from './surfaceFailedMcpServers.js'
import { mapFailedMcpServersForDelta } from './searchExtraTools.js'
import { getCompanionIntroAttachment } from '../buddy/prompt.js'
import { isTodoV2Enabled } from './tasks.js'
import { isAgentSwarmsEnabled } from './agentSwarmsEnabled.js'
import { getAgentAskNoticeAttachment } from '../tasks/LocalAgentTask/LocalAgentTask.js'
import { getMessagesAfterCompactBoundary } from './messages.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import type { GetAttachmentsOptions, Attachment } from './attachments/types.js'
import {
  getQueuedCommandAttachments,
  getTaskReminderAttachments,
  getTodoReminderAttachments,
  getTeammateMailboxAttachments,
  getTeamContextAttachment,
  getAgentPendingMessageAttachments,
  getUnifiedTaskAttachments,
  getAsyncHookResponseAttachments,
} from './attachments/tasksTeamsHooks.js'
import {
  getAgentListingDeltaAttachment,
  getSandboxInstructionsAttachment,
  processMcpResourceAttachments,
  processAgentMentions,
  processSkillMentions,
  getSentSkillAttachmentState,
  getDeferredToolsDeltaAttachment,
  getMcpInstructionsDeltaAttachment,
  getDynamicSkillAttachments,
  getSkillListingAttachments,
} from './attachments/skillsAndMcp.js'
import {
  maskPickedRefs,
  maybe,
  createAttachmentMessage,
} from './attachments/shared.js'
import {
  processDisabledFileMentions,
  processAtMentionedFiles,
  getChangedFiles,
} from './attachments/fileAttachments.js'
import {
  getNestedMemoryAttachments,
  filterWithheldMemoryDuplicates,
} from './attachments/memoryAttachments.js'
import {
  getDateChangeAttachments,
  getUltrathinkEffortAttachment,
  getPlanModeAttachments,
  getPlanModeExitAttachment,
  getWorkflowKeywordAttachments,
  getUltraEffortAttachments,
  getAutoModeAttachments,
  getAutoModeExitAttachment,
  getCriticalSystemReminderAttachment,
  getPastedContentNoteAttachment,
  getTotalTokensReminderAttachment,
  getMaxBudgetUsdAttachment,
  getContextEfficiencyAttachment,
  getOutputStyleAttachment,
  getTokenUsageAttachment,
  getOutputTokenUsageAttachment,
} from './attachments/modeAndEffortReminders.js'
import {
  getSelectedLinesFromIDE,
  getOpenedFileFromIDE,
  getDiagnosticAttachments,
  getLSPDiagnosticAttachments,
} from './attachments/ideAndDiagnostics.js'
import {
  getPluginRulesAttachmentsFromContext,
  isPluginRulesConfigured,
} from './plugins/pluginRules.js'

export type {
  AgentMentionAttachment,
  HookAttachment,
  HookPermissionDecisionAttachment,
  HookDeferredToolAttachment,
  Attachment,
  ExtendedAttachment328,
  GetAttachmentsOptions,
} from './attachments/types.js'
export { ULTRA_EFFORT_CONFIG } from './attachments/types.js'
export {
  createAttachmentMessage,
  filterAtMentionDirEntries,
} from './attachments/shared.js'
export {
  collectToolResultCutMap,
  resolveToolResultCutStandIns,
  applyToolResultCutStandIns,
} from './attachments/toolResultStandIns.js'
export {
  MAX_AT_MENTION_FILES,
  processDisabledFileMentions,
  tryGetPDFReference,
  generateFileAttachment,
} from './attachments/fileAttachments.js'
export {
  createWithheldMemoryAttachments,
  filterWithheldMemoryDuplicates,
  getNestedMemoryCharLimit,
  truncateNestedMemoryToStart,
  memoryFilesToAttachments,
  memoryHeader,
  startRelevantMemoryPrefetch,
  filterDuplicateMemoryAttachments,
} from './attachments/memoryAttachments.js'
export {
  getDeferredToolsDeltaAttachment,
  getAgentListingDeltaAttachment,
  getMcpInstructionsDeltaAttachment,
  MAX_AT_MENTION_TELEMETRY_PER_PROMPT,
  processAgentMentions,
  getSentSkillAttachmentState,
  resetSentSkillNames,
  forgetSentSkillNames,
  suppressNextSkillListing,
  suppressNextSkillDiscovery,
  collectPriorSkillListings,
  filterUnsentSkillsFromTranscript,
  getSandboxInstructionsAttachment,
  processSkillMentions,
} from './attachments/skillsAndMcp.js'
export {
  getWorkflowKeywordAttachments,
  getUltraEffortAttachments,
  isTypedUltrathinkPrompt,
  getPastedContentNoteAttachment,
  formatMidTurnCloudUserPromptSubmitBlock,
} from './attachments/modeAndEffortReminders.js'
export {
  getQueuedCommandAttachments,
  isDuplicateSessionStartHookResponse,
} from './attachments/tasksTeamsHooks.js'

// Conditional require for DCE. All skill-search string literals that would
// otherwise leak into external builds live inside this module; the only
// surface in THIS file is the turn-0 skill_discovery maybe() call below.
/* eslint-disable @typescript-eslint/no-require-imports */
const skillSearchModules = feature('EXPERIMENTAL_SKILL_SEARCH')
  ? {
      prefetch:
        require('../services/skillSearch/prefetch.js') as typeof import('../services/skillSearch/prefetch.js'),
    }
  : null

const searchExtraToolsModules = feature('EXPERIMENTAL_SEARCH_EXTRA_TOOLS')
  ? {
      prefetch:
        require('../services/searchExtraTools/prefetch.js') as typeof import('../services/searchExtraTools/prefetch.js'),
    }
  : null

export async function getAttachments(
  input: string | null,
  toolUseContext: ToolUseContext,
  ideSelection: IDESelection | null,
  queuedCommands: QueuedCommand[],
  messages?: Message[],
  querySource?: QuerySource,
  options?: GetAttachmentsOptions,
): Promise<Attachment[]> {
  let attachmentsDisabled = isEnvTruthy(
    process.env.CLAUDE_CODE_DISABLE_ATTACHMENTS,
  )
  try {
    const { isAttachmentsDisabled } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./residualFinalEnvGates.js') as typeof import('./residualFinalEnvGates.js')
    attachmentsDisabled = isAttachmentsDisabled()
  } catch {
    // residual helpers optional
  }
  if (attachmentsDisabled || isEnvTruthy(process.env.CLAUDE_CODE_SIMPLE)) {
    // densable gn Are: inputMentionsOnly + attachments off → [].
    if (options?.inputMentionsOnly === true) {
      return []
    }
    // query.ts:removeFromQueue dequeues these unconditionally after
    // getAttachmentMessages runs — returning [] here silently drops them.
    // Coworker runs with --bare and depends on task-notification for
    // mid-tool-call notifications from Local*Task/Remote*Task.
    const queued = await getQueuedCommandAttachments(queuedCommands)
    // Official 2.1.328 (`chunk@294254613.js:4091450`): CLAUDE_CODE_SIMPLE returns
    // only queued commands, whereas `--bare` / CLAUDE_CODE_DISABLE_ATTACHMENTS
    // keeps `agent_listing_delta` and `sandbox_instructions`.
    if (isEnvTruthy(process.env.CLAUDE_CODE_SIMPLE)) {
      return queued
    }
    return [
      ...queued,
      ...getAgentListingDeltaAttachment(toolUseContext, messages),
      ...getSandboxInstructionsAttachment(
        toolUseContext.options?.tools ?? [],
        messages,
      ),
    ]
  }

  // This will slow down submissions
  // TODO: Compute attachments as the user types, not here (though we use this
  // function for slash command prompts too)
  const abortController = createAbortController()
  const timeoutId = setTimeout(ac => ac.abort(), 1000, abortController)
  const context = { ...toolUseContext, abortController }

  const isMainThread = !toolUseContext.agentId

  // Attachments which are added in response to on user input
  // densable 2.1.228 #12 xTt: hardened skill bodies must not expand @ mentions.
  const skipAtMentions = options?.skipAtMentions === true
  const mentionsOnly = options?.inputMentionsOnly === true
  const maskedInput = input !== null ? maskPickedRefs(input) : null
  const maskedPreExpansion =
    options?.preExpansionInput !== undefined
      ? maskPickedRefs(options.preExpansionInput)
      : undefined
  const userInputAttachments = maskedInput
    ? [
        ...(skipAtMentions
          ? []
          : [
              maybe('at_mentioned_files', () =>
                isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS) ||
                (options?.fromConnector === true &&
                  getFeatureValue_CACHED_MAY_BE_STALE(
                    'tengu_pure_squid',
                    false,
                  ) === true)
                  ? Promise.resolve(processDisabledFileMentions(maskedInput))
                  : processAtMentionedFiles(maskedInput, context),
              ),
              maybe('mcp_resources', () =>
                processMcpResourceAttachments(maskedInput, context),
              ),
              maybe('agent_mentions', () =>
                Promise.resolve(
                  processAgentMentions(
                    maskedInput,
                    toolUseContext.options.agentDefinitions.activeAgents,
                  ),
                ),
              ),
              maybe('skill_mentions', () =>
                Promise.resolve(
                  options?.isHumanTypedPrompt === true &&
                    isMainThread &&
                    (toolUseContext.options.tools ?? []).some(t =>
                      toolMatchesName(t, SKILL_TOOL_NAME),
                    ) &&
                    getFeatureValue_CACHED_MAY_BE_STALE(
                      'tengu_humble_emerson',
                      true,
                    )
                    ? processSkillMentions(
                        maskedPreExpansion ?? maskedInput,
                        toolUseContext.options.commands ?? [],
                        { typed: options.preExpansionInput !== undefined },
                      )
                    : [],
                ),
              ),
            ]),
        // Skill discovery on turn 0 (user input as signal). Inter-turn
        // discovery runs via startSkillDiscoveryPrefetch in query.ts,
        // gated on write-pivot detection — see skillSearch/prefetch.ts.
        // feature() here lets DCE drop the 'skill_discovery' string (and the
        // function it calls) from external builds.
        //
        // skipSkillDiscovery gates out the SKILL.md-expansion path
        // (getMessagesForPromptSlashCommand). When a skill is invoked, its
        // SKILL.md content is passed as `input` here to extract @-mentions —
        // but that content is NOT user intent and must not trigger discovery.
        // Without this gate, a 110KB SKILL.md fires ~3.3s of chunked AKI
        // queries on every skill invocation (session 13a9afae).
        ...(mentionsOnly
          ? []
          : (
                feature('EXPERIMENTAL_SKILL_SEARCH')
                  ? skillSearchModules && !options?.skipSkillDiscovery
                  : false
              )
            ? [
                maybe('skill_discovery', async () => {
                  const skillAttState = getSentSkillAttachmentState()
                  if (skillAttState.suppressNextDiscovery) {
                    skillAttState.suppressNextDiscovery = false
                    return []
                  }
                  const result =
                    await skillSearchModules?.prefetch.getTurnZeroSkillDiscovery(
                      maskedInput,
                      messages ?? [],
                      context,
                    )
                  return result ? [result] : []
                }),
              ]
            : []),
        // Tool discovery on turn 0. Inter-turn discovery runs via
        // startSearchExtraToolsPrefetch in query.ts.
        ...(mentionsOnly
          ? []
          : (
                feature('EXPERIMENTAL_SEARCH_EXTRA_TOOLS')
                  ? searchExtraToolsModules && !options?.skipSkillDiscovery
                  : false
              )
            ? [
                maybe('tool_discovery', async () => {
                  if (getSentSkillAttachmentState().suppressNextDiscovery) {
                    return []
                  }
                  const result =
                    await searchExtraToolsModules?.prefetch.getTurnZeroSearchExtraToolsPrefetch(
                      maskedInput,
                      context.options.tools ?? [],
                    )
                  return result ? [result] : []
                }),
              ]
            : []),
      ]
    : []

  // Process user input attachments first (includes @mentioned files)
  // This ensures files are added to nestedMemoryAttachmentTriggers before nested_memory processes them
  const userAttachmentResults = await Promise.all(userInputAttachments)

  // densable 2.1.232 #2 `_mv` peer_mentions: human-typed only, uses preExpansionInput.
  // Runs after file mentions so we can drop tokens that already resolved as files.
  // feature() must sit alone in an if condition (bun:bundle restriction).
  if (feature('UDS_INBOX')) {
    if (
      !skipAtMentions &&
      options?.isHumanTypedPrompt === true &&
      options.preExpansionInput !== undefined
    ) {
      try {
        const { processPeerMentions } = await import('./peerAtMention.js')
        const fileTokens = new Set<string>()
        for (const batch of userAttachmentResults) {
          for (const a of batch) {
            if ('displayPath' in a && typeof a.displayPath === 'string') {
              fileTokens.add(a.displayPath)
            }
            if ('filename' in a && typeof a.filename === 'string') {
              fileTokens.add(a.filename)
            }
            if (a.type === 'directory' && 'path' in a) {
              fileTokens.add(String((a as { path: string }).path))
            }
          }
        }
        const peerAttachments = await processPeerMentions(
          options.preExpansionInput,
          fileTokens,
        )
        if (peerAttachments.length > 0) {
          userAttachmentResults.push(peerAttachments as Attachment[])
        }
      } catch {
        // peer mention optional
      }
    }
  }

  if (mentionsOnly) {
    const nested = await maybe('nested_memory', () =>
      getNestedMemoryAttachments(context),
    )
    clearTimeout(timeoutId)
    return (
      [...userAttachmentResults.flat(), ...nested] as Attachment[]
    ).filter(a => a !== undefined && a !== null)
  }

  // Thread-safe attachments available in sub-agents
  // NOTE: These must be created AFTER userInputAttachments completes to ensure
  // nestedMemoryAttachmentTriggers is populated before getNestedMemoryAttachments runs
  const allThreadAttachments = [
    // queuedCommands is already agent-scoped by the drain gate in query.ts —
    // main thread gets agentId===undefined, subagents get their own agentId.
    // Must run for all threads or subagent notifications drain into the void
    // (removed from queue by removeFromQueue but never attached).
    maybe('queued_commands', () => getQueuedCommandAttachments(queuedCommands)),
    maybe('sandbox_instructions', () =>
      Promise.resolve(
        getSandboxInstructionsAttachment(
          toolUseContext.options?.tools ?? [],
          messages,
        ),
      ),
    ),
    maybe('date_change', () =>
      Promise.resolve(getDateChangeAttachments(messages)),
    ),
    maybe('ultrathink_effort', () =>
      Promise.resolve(
        getUltrathinkEffortAttachment(
          options?.markedInput
            ? maskPickedRefs(options.markedInput)
            : maskedInput,
          toolUseContext.options.mainLoopModel,
        ),
      ),
    ),
    maybe('deferred_tools_delta', () =>
      Promise.resolve(
        getDeferredToolsDeltaAttachment(
          toolUseContext.options.tools,
          toolUseContext.options.mainLoopModel,
          messages,
          {
            callSite: isMainThread
              ? 'attachments_main'
              : 'attachments_subagent',
            querySource,
          },
          // densable iCr: pass MCP status so mid-turn connect/auth/fail is announced
          (toolUseContext.options.mcpClients ?? [])
            .filter(c => c.type === 'pending')
            .map(c => c.name),
          getIsNonInteractiveSession()
            ? (toolUseContext.options.mcpClients ?? [])
                .filter(c => c.type === 'needs-auth')
                .map(c => c.name)
            : undefined,
          // densable 2.1.247 Xb — tengu_surface_failed_mcp_servers default true
          shouldSurfaceFailedMcpServers()
            ? mapFailedMcpServersForDelta(
                toolUseContext.options.mcpClients ?? [],
              )
            : undefined,
        ),
      ),
    ),
    maybe('agent_listing_delta', () =>
      Promise.resolve(getAgentListingDeltaAttachment(toolUseContext, messages)),
    ),
    maybe('mcp_instructions_delta', () =>
      Promise.resolve(
        getMcpInstructionsDeltaAttachment(
          toolUseContext.options.mcpClients,
          toolUseContext.options.tools,
          toolUseContext.options.mainLoopModel,
          messages,
        ),
      ),
    ),
    ...(feature('BUDDY')
      ? [
          maybe('companion_intro', () =>
            Promise.resolve(getCompanionIntroAttachment(messages)),
          ),
        ]
      : []),
    maybe('changed_files', () => getChangedFiles(context)),
    maybe('nested_memory', () => getNestedMemoryAttachments(context)),
    // relevant_memories moved to async prefetch (startRelevantMemoryPrefetch)
    maybe('dynamic_skill', () => getDynamicSkillAttachments(context)),
    maybe('skill_listing', () => getSkillListingAttachments(context, messages)),
    ...(isPluginRulesConfigured()
      ? [
          maybe('plugin_rules', () =>
            Promise.resolve(
              getPluginRulesAttachmentsFromContext(
                toolUseContext,
                messages,
              ) as unknown as Attachment[],
            ),
          ),
        ]
      : []),
    // Inter-turn skill discovery now runs via startSkillDiscoveryPrefetch
    // (query.ts, concurrent with the main turn). The blocking call that
    // previously lived here was the assistant_turn signal — 97% of those
    // Haiku calls found nothing in prod. Prefetch + await-at-collection
    // replaces it; see src/services/skillSearch/prefetch.ts.
    maybe('plan_mode', () => getPlanModeAttachments(messages, toolUseContext)),
    maybe('plan_mode_exit', () => getPlanModeExitAttachment(toolUseContext)),
    // densable p2y: human-typed "ultracode" keyword → workflow_keyword_request.
    // densable gates: FE() (workflows enabled) && isHumanTypedPrompt &&
    // !suppressWorkflowKeyword && VBn() (workflowKeywordTriggerEnabled).
    maybe('workflow_keyword', () =>
      Promise.resolve(
        getWorkflowKeywordAttachments(maskedInput, {
          isHumanTypedPrompt: options?.isHumanTypedPrompt === true,
          preExpansionInput: maskedPreExpansion,
          suppressWorkflowKeyword: options?.suppressWorkflowKeyword === true,
        }),
      ),
    ),
    // densable f2y: session ultracode enter/exit/sparse maintenance reminders.
    // densable only ran this on isRegularUserPrompt; we attach on every
    // getAttachments call but f2y itself throttles via human-turn counting
    // and only emits when the mode state flips or maintenance is due.
    maybe('ultra_effort', () =>
      Promise.resolve(
        options?.isRegularUserPrompt || options?.deliveredTurnStart
          ? getUltraEffortAttachments(messages, toolUseContext)
          : [],
      ),
    ),
    ...(feature('TRANSCRIPT_CLASSIFIER')
      ? [
          maybe('auto_mode', () =>
            getAutoModeAttachments(messages, toolUseContext),
          ),
          maybe('auto_mode_exit', () =>
            getAutoModeExitAttachment(toolUseContext),
          ),
        ]
      : []),
    maybe('todo_reminders', () =>
      isTodoV2Enabled()
        ? getTaskReminderAttachments(messages, toolUseContext)
        : getTodoReminderAttachments(messages, toolUseContext),
    ),
    ...(isAgentSwarmsEnabled()
      ? [
          // Skip teammate mailbox for the session_memory forked agent.
          // It shares AppState.teamContext with the leader, so isTeamLead resolves
          // true and it reads+marks-as-read the leader's DMs as ephemeral attachments,
          // silently stealing messages that should be delivered as permanent turns.
          ...(querySource === 'session_memory'
            ? []
            : [
                maybe('teammate_mailbox', async () =>
                  getTeammateMailboxAttachments(toolUseContext),
                ),
              ]),
          maybe('team_context', async () =>
            getTeamContextAttachment(messages ?? []),
          ),
        ]
      : []),
    maybe('agent_pending_messages', async () =>
      getAgentPendingMessageAttachments(toolUseContext),
    ),
    maybe('critical_system_reminder', () =>
      Promise.resolve([
        ...getCriticalSystemReminderAttachment(toolUseContext),
        ...getPastedContentNoteAttachment(
          options?.markedInput ?? input,
          messages ?? [],
        ),
      ]),
    ),
    // Official 2.1.328 (`chunk@294254613.js:4098200-4099400`): both
    // `total_tokens_reminder` and `budget_usd` run on all threads (including
    // subagents), not only the main thread. Retired `compaction_reminder` is
    // no longer emitted.
    maybe('total_tokens_reminder', async () =>
      Promise.resolve(
        getTotalTokensReminderAttachment(
          messages ?? [],
          toolUseContext.options.mainLoopModel,
          toolUseContext.agentId,
        ),
      ),
    ),
    maybe('budget_usd', async () =>
      Promise.resolve(
        getMaxBudgetUsdAttachment(toolUseContext.options.maxBudgetUsd),
      ),
    ),
    ...(feature('HISTORY_SNIP')
      ? [
          maybe('context_efficiency', () =>
            Promise.resolve(getContextEfficiencyAttachment(messages ?? [])),
          ),
        ]
      : []),
  ]

  // Attachments which are semantically only for the main conversation or don't have concurrency-safe implementations
  const mainThreadAttachments = isMainThread
    ? [
        maybe('ide_selection', async () =>
          getSelectedLinesFromIDE(ideSelection, toolUseContext),
        ),
        maybe('ide_opened_file', async () =>
          getOpenedFileFromIDE(ideSelection, toolUseContext),
        ),
        // Official 2.1.328 (`chunk@294254613.js:4099115`): process IDE selections
        // captured on queued prompt / task-notification commands.
        maybe('queued_ide_selections', async () =>
          (
            await Promise.all(
              queuedCommands
                .filter(
                  cmd =>
                    cmd.mode === 'prompt' || cmd.mode === 'task-notification',
                )
                .flatMap(({ ideSelection: queuedSel }) =>
                  queuedSel
                    ? [
                        getSelectedLinesFromIDE(queuedSel, toolUseContext),
                        getOpenedFileFromIDE(queuedSel, toolUseContext),
                      ]
                    : [],
                ),
            )
          ).flat(),
        ),
        maybe('output_style', async () =>
          getOutputStyleAttachment(toolUseContext),
        ),
        maybe('diagnostics', async () =>
          getDiagnosticAttachments(toolUseContext),
        ),
        maybe('lsp_diagnostics', async () =>
          getLSPDiagnosticAttachments(toolUseContext),
        ),
        maybe('unified_tasks', async () =>
          getUnifiedTaskAttachments(toolUseContext),
        ),
        // Official 2.1.327 (#426): surface background agents waiting >=30s on permission prompts.
        maybe('agent_ask_notice', () => {
          const registry = toolUseContext.taskRegistry ?? {
            get: (id: string) => toolUseContext.getAppState().tasks[id],
          }
          return Promise.resolve(
            getAgentAskNoticeAttachment(
              getSessionId(),
              registry,
              getMessagesAfterCompactBoundary(messages ?? []),
            ),
          )
        }),
        maybe('async_hook_responses', async () =>
          getAsyncHookResponseAttachments(messages),
        ),
        maybe('token_usage', async () =>
          Promise.resolve(
            getTokenUsageAttachment(
              messages ?? [],
              toolUseContext.options.mainLoopModel,
            ),
          ),
        ),
        ...(input === null &&
        options?.isRegularUserPrompt !== true &&
        options?.deliveredTurnStart !== true
          ? [
              maybe('silent_turn_reminder', () => {
                try {
                  /* eslint-disable @typescript-eslint/no-require-imports */
                  const {
                    leftoverSilentTurnFocusOff,
                    leftoverSilentTurnReminder,
                    leftoverSilentTurnReminderAttachments,
                  } =
                    require('./collapseReadSearch.js') as typeof import('./collapseReadSearch.js')
                  /* eslint-enable @typescript-eslint/no-require-imports */
                  if (leftoverSilentTurnFocusOff()) return Promise.resolve([])
                  if (
                    !leftoverSilentTurnReminder(
                      toolUseContext.options.mainLoopModel,
                    )
                  ) {
                    return Promise.resolve([])
                  }
                  return Promise.resolve(
                    leftoverSilentTurnReminderAttachments(messages ?? []),
                  )
                } catch {
                  return Promise.resolve([])
                }
              }),
            ]
          : []),
        maybe('output_token_usage', async () =>
          Promise.resolve(getOutputTokenUsageAttachment()),
        ),
      ]
    : []

  // Process thread and main thread attachments in parallel (no dependencies between them)
  const [threadAttachmentResults, mainThreadAttachmentResults] =
    await Promise.all([
      Promise.all(allThreadAttachments),
      Promise.all(mainThreadAttachments),
    ])

  clearTimeout(timeoutId)
  // Defensive: a getter leaking [undefined] crashes .map(a => a.type) below.
  const combined = (
    [
      ...userAttachmentResults.flat(),
      ...threadAttachmentResults.flat(),
      ...mainThreadAttachmentResults.flat(),
    ] as Attachment[]
  ).filter(a => a !== undefined && a !== null)
  const deduped = filterWithheldMemoryDuplicates(combined)
  // Official 2.1.333 (#337) & 2.1.334 (#444): dispatch `prompt.attachment`
  // mod hooks with resume cache & plugin-update invalidation when hooked.
  try {
    const { hasMatchingFunctionHook } = await import(
      './plugins/functionHooks/state.js'
    )
    if (hasMatchingFunctionHook('prompt.attachment')) {
      const [
        { dispatchPromptAttachmentHook },
        { isSessionResumedForPromptAttachments },
      ] = await Promise.all([
        import('./plugins/functionHooks/uiRender.js'),
        import('./plugins/functionHooks/runtimeWave334.js'),
      ])
      const isResume =
        options?.isResume !== undefined
          ? Boolean(options.isResume)
          : isSessionResumedForPromptAttachments()
      const transformed: Attachment[] = []
      const seenKeyCounts = new Map<string, number>()
      for (const att of deduped) {
        const baseKey = computeStablePromptAttachmentKey(att)
        const occurrence = seenKeyCounts.get(baseKey) ?? 0
        seenKeyCounts.set(baseKey, occurrence + 1)
        const key = occurrence === 0 ? baseKey : `${baseKey}#${occurrence}`
        const res = await dispatchPromptAttachmentHook(
          key,
          att as unknown as Record<string, unknown>,
          { isResume },
        )
        if (res.action === 'omit') continue
        if (
          res.action === 'rewrite' &&
          res.value &&
          typeof res.value === 'object'
        ) {
          transformed.push(res.value as Attachment)
        } else {
          transformed.push(att)
        }
      }
      return transformed
    }
  } catch {
    // hook failure must not break attachment pipeline
  }
  return deduped
}

export async function* getAttachmentMessages(
  input: string | null,
  toolUseContext: ToolUseContext,
  ideSelection: IDESelection | null,
  queuedCommands: QueuedCommand[],
  messages?: Message[],
  querySource?: QuerySource,
  options?: GetAttachmentsOptions,
): AsyncGenerator<AttachmentMessage, void> {
  // TODO: Compute this upstream
  const attachments = await getAttachments(
    input,
    toolUseContext,
    ideSelection,
    queuedCommands,
    messages,
    querySource,
    options,
  )

  if (attachments.length === 0) {
    return
  }

  logEvent('tengu_attachments', {
    attachment_types: attachments.map(
      _ => _.type,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  for (const attachment of attachments) {
    yield createAttachmentMessage(attachment)
  }
}

function stableAttachmentJson(value: unknown): string {
  const seen = new WeakSet<object>()
  const normalize = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object') return v
    if (seen.has(v)) return '[Circular]'
    seen.add(v)
    if (Array.isArray(v)) {
      return v.map(normalize)
    }
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(v as Record<string, unknown>).sort()) {
      out[key] = normalize((v as Record<string, unknown>)[key])
    }
    return out
  }
  try {
    return JSON.stringify(normalize(value)) ?? ''
  } catch {
    return String(value)
  }
}

/**
 * Official 2.1.333 (#337) & 2.1.334 (#444): compute a stable attachment cache
 * key from attachment type + canonical content digest instead of array index.
 */
export function computeStablePromptAttachmentKey(att: Attachment): string {
  const digest = createHash('sha256')
    .update(att.type)
    .update('\0')
    .update(stableAttachmentJson(att))
    .digest('hex')
    .slice(0, 16)
  return `${att.type}:${digest}`
}

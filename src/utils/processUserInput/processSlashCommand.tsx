import { feature } from 'bun:bundle';
import type { ContentBlockParam, TextBlockParam } from '@anthropic-ai/sdk/resources';
import { randomUUID } from 'crypto';
import { setPromptId } from 'src/bootstrap/state.js';
import {
  builtInCommandNames,
  type Command,
  type CommandBase,
  findCommand,
  getCommand,
  getCommandName,
  isCommandEnabled,
  type PromptCommand,
} from 'src/commands.js';
import { NO_CONTENT_MESSAGE } from 'src/constants/messages.js';
import type { SetToolJSXFn, ToolUseContext } from 'src/Tool.js';
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  MessageOrigin,
  NormalizedUserMessage,
  ProgressMessage,
  UserMessage,
} from 'src/types/message.js';
import type { PermissionMode } from 'src/types/permissions.js';
import type { QueuedCommand } from 'src/types/textInputTypes.js';
import { addInvokedSkill, getClientType, getSessionId, isReplBridgeActive } from '../../bootstrap/state.js';
import { COMMAND_MESSAGE_TAG, COMMAND_NAME_TAG } from '../../constants/xml.js';
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js';
import type { IDESelection } from '../../hooks/useIdeSelection.js';
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
  logEvent,
} from '../../services/analytics/index.js';
import { getDumpPromptsPath } from '../../services/api/dumpPrompts.js';
import { buildPostCompactMessages } from '../../services/compact/compact.js';
import { resetMicrocompactState } from '../../services/compact/microCompact.js';
import type { Progress as AgentProgress } from 'src/tools/AgentTool/AgentTool.js';
import { isRunAgentSpinnerMode, runAgent } from 'src/tools/AgentTool/runAgent.js';
import { renderToolUseProgressMessage } from 'src/tools/AgentTool/UI.js';
import type { CommandResultDisplay } from '../../types/command.js';
import { createAbortController } from '../abortController.js';
import { getAgentContext } from '../agentContext.js';
import {
  type Attachment,
  createAttachmentMessage,
  type GetAttachmentsOptions,
  getAttachmentMessages,
} from '../attachments.js';
import type { PastedContent } from '../config.js';
import { logForDebugging } from '../debug.js';
import { isCoordinatorMainThread } from '../../coordinator/coordinatorMode.js';
import { canRunSkillInBackgroundNow, filterSkillDisallowedToolsForSubagent } from 'src/tools/SkillTool/SkillTool.js';
import { SKILL_TOOL_NAME } from 'src/tools/SkillTool/constants.js';
import { isEnvTruthy } from '../envUtils.js';
import { AbortError, errorMessage, isAbortError, MalformedCommandError } from '../errors.js';
import { getDisplayPath } from '../file.js';
import { extractResultText, prepareForkedCommandContext } from '../forkedAgent.js';
import {
  formatForkedSkillLaunchMarker,
  launchBackgroundForkedSkill,
  shouldBackgroundForkedSkill,
} from '../forkedSkillBackground.js';
import { getFsImplementation } from '../fsOperations.js';
import {
  executeUserPromptSubmitHooks,
  getUserPromptSubmitHookBlockingMessage,
  runUserPromptExpansionHook,
} from '../hooks.js';
import { isFullscreenEnvEnabled } from '../fullscreen.js';
import { isCommandImmediate } from '../immediateCommand.js';
import { toArray } from '../generators.js';
import { registerSkillHooks } from '../hooks/registerSkillHooks.js';
import { logError } from '../log.js';
import { enqueue, enqueuePendingNotification } from '../messageQueueManager.js';
import {
  createCommandInputMessage,
  type LocalCommandRun,
  createSyntheticUserCaveatMessage,
  createSystemMessage,
  createUserInterruptionMessage,
  createUserMessage,
  formatCommandInputTags,
  isCompactBoundaryMessage,
  isSystemLocalCommandMessage,
  normalizeMessages,
  prepareUserContent,
} from '../messages.js';
import type { ModelAlias } from '../model/aliases.js';
import { getAPIProvider } from '../model/providers.js';
import { parseToolListFromCLI } from '../permissions/permissionSetup.js';
import { inputPromptStampTelemetry } from './artStamps.js';
import { hasPermissionsToUseTool } from '../permissions/permissions.js';
import { isOfficialMarketplaceName, parsePluginIdentifier } from '../plugins/pluginIdentifier.js';
import { resolveTrustedSkillAllowedTools } from '../permissions/skillAllowedToolsTrust.js';
import { isRestrictedToPluginOnly, isSourceAdminTrusted } from '../settings/pluginOnlyPolicy.js';
import { shouldSkipSkillAttachments } from '../skills/skillAttachmentSkip.js';
import { resolveSkillEffort, resolveSkillExecutionContext } from '../skills/skillExecutionContext.js';
import { getSkillPromptBlocks } from '../skills/skillPromptHook.js';
import {
  isSkillFullyDisabledByOverride,
  isSkillModelInvocationBlockedByOverride,
  resolveSkillOverrideMode,
} from '../residualFinalEnvGates.js';
import { getInitialSettings } from '../settings/settings.js';
import { parseSlashCommand } from '../slashCommandParsing.js';
import { slashCommandEditDistance, suggestSlashCommand } from '../slashCommandSuggest.js';
import { sleep } from '../sleep.js';
import { incrementPluginUsage } from '../plugins/pluginUsagePending.js';
import {
  type FunctionHookHopSite,
  getPanesTerminalSize,
  hasMatchingFunctionHook,
  runFunctionHookChain,
} from '../plugins/functionHooksModules.js';
import { pinValue, restorePinnedKeys } from '../plugins/functionHooksHop.js';
import { recordSkillUsage } from '../suggestions/skillUsageTracking.js';
import { logOTelEvent, redactIfDisabled } from '../telemetry/events.js';
import { buildPluginCommandTelemetryFields, logSkillActivatedOTelEvent } from '../telemetry/pluginTelemetry.js';
import { getAssistantMessageContentLength } from '../tokens.js';
import { createAgentId } from '../uuid.js';
import { finalizeAutonomyRunCompleted, finalizeAutonomyRunFailed } from '../autonomyRuns.js';
import { getWorkload } from '../workloadContext.js';
import { takeCommandRunWait, wrapCommandRunWait } from './commandRunWaits.js';
import type {
  ProcessUserInputBaseResult,
  ProcessUserInputContext,
  SlashLineCheckFn,
  SlashLineCheckResult,
} from './processUserInput.js';
import { parseStackedSlashCommands, shouldParseStackedSlash, STACKED_SLASH_LIMIT } from './stackedSlashExpansion.js';
import { getDisabledCommandReason } from '../status.js';
import {
  formatCodeReviewForegroundForkResult,
  resolveFallbackCodeReviewHiddenSeverities,
} from '../codeReviewFormat.js';

const COMMANDS_ANSWERING_OWN_HELP = new Set([
  'model',
  'effort',
  'config',
  'settings',
  'mcp',
  'advisor',
  'output-style',
]);

/**
 * Official 2.1.326 #130 (`QBe`): intercept `--help`/`-h` on built-in slash
 * commands so `/clear --help` shows usage instead of running `/clear`, and
 * route `/help <cmd>` to `/<cmd> --help` for commands that answer their own help.
 */
export function rewriteSlashHelpInvocation(inputString: string, commands: Command[]): string {
  if (!inputString.trimStart().startsWith('/')) {
    return inputString;
  }
  const parsed = parseSlashCommand(inputString.trim());
  if (!parsed) {
    return inputString;
  }
  const { commandName, args } = parsed;
  const trimmedArgs = args.trim();
  const findEnabled = (name: string): Command | undefined => {
    const cmd = findCommand(name, commands);
    return cmd && isCommandEnabled(cmd) ? cmd : undefined;
  };
  const isBuiltinCommand = (cmd: Command): boolean =>
    cmd.type !== 'prompt' || cmd.source === 'builtin' || cmd.source === 'bundled';
  const answersOwnHelp = (cmd: Command): boolean =>
    COMMANDS_ANSWERING_OWN_HELP.has(cmd.name) || Boolean((cmd as { answersHelp?: boolean }).answersHelp);

  if (trimmedArgs === '--help' || trimmedArgs === '-h') {
    const target = findEnabled(commandName);
    if (!target || !isBuiltinCommand(target) || answersOwnHelp(target) || !findEnabled('help')) {
      return inputString;
    }
    return target.name === 'help' ? '/help' : `/help ${commandName}`;
  }

  if (commandName === 'help' && trimmedArgs && findEnabled('help')) {
    const subName = trimmedArgs.replace(/^\//, '');
    const subTarget = findEnabled(subName);
    if (subTarget && answersOwnHelp(subTarget)) {
      return `/${subName} --help`;
    }
  }

  return inputString;
}

type SlashCommandResult = ProcessUserInputBaseResult & {
  command: Command;
  metaTexts?: readonly string[];
};

/**
 * Official 2.1.333 (#340, gold `f_e`): Command answers name only the plugin
 * that actually wrote the answer (`plugin` is omitted when the engine wrote it).
 */
export function slashCommandRun(command: Command, args: string, opts?: { plugin?: string }): LocalCommandRun {
  return {
    command: getCommandName(command),
    args,
    ...(opts?.plugin !== undefined ? { plugin: opts.plugin } : {}),
  };
}

const DEFAULT_COMMAND_PRESENTATION_COLUMNS = 80;

const commandRunSite: FunctionHookHopSite = {
  restoreArgument: (passed, original) => restorePinnedKeys(['presentation'], passed, original),
  checkArgument: (passed, original) => {
    if (passed.command !== original.command) {
      return 'a changed command (the engine runs the one it resolved)';
    }
    if (pinValue(passed.presentation) !== pinValue(original.presentation)) {
      return 'a changed presentation (pinned: where the answer shows is a fact)';
    }
    if (typeof passed.args !== 'string') {
      return 'no { args } (a string)';
    }
    return undefined;
  },
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function withSafeSessionHooksContext(context: ProcessUserInputContext): ProcessUserInputContext {
  type SessionHooksMap = ReturnType<ProcessUserInputContext['getAppState']>['sessionHooks'];
  const state = context.getAppState() as Partial<ReturnType<ProcessUserInputContext['getAppState']>> | undefined;
  if (!state || state.sessionHooks !== undefined) {
    return context;
  }
  const emptySessionHooks: SessionHooksMap = new Map();
  return {
    ...context,
    getAppState: () => {
      const current = context.getAppState();
      if (!current || (current as { sessionHooks?: SessionHooksMap }).sessionHooks !== undefined) {
        return current;
      }
      return { ...current, sessionHooks: emptySessionHooks };
    },
  };
}

function resolveCommandRunOrigin(
  context: ProcessUserInputContext,
  submissionOrigin: { kind?: string } | undefined,
  modelScheduledOrigin: boolean | undefined,
): { kind: string } {
  if (modelScheduledOrigin) {
    return { kind: 'scheduled-trigger' };
  }
  if (submissionOrigin?.kind === 'task-notification') {
    return { kind: 'task-notification' };
  }
  const bridgeOrigin =
    submissionOrigin?.kind === 'bridge' ||
    (context as { dispatchedOverBridge?: boolean }).dispatchedOverBridge === true;
  if (bridgeOrigin) {
    return { kind: 'bridge' };
  }
  return { kind: 'composer' };
}

function resolveCommandRunPresentation(context: ProcessUserInputContext): {
  isFullscreen: boolean;
  columns: number;
} {
  const isFullscreen =
    context.presentation !== undefined ? context.presentation === 'fullscreen' : isFullscreenEnvEnabled();
  const paneColumns = getPanesTerminalSize()?.columns;
  const stdoutColumns = process.stdout?.columns;
  const columns =
    paneColumns ??
    (typeof stdoutColumns === 'number' && stdoutColumns > 0 ? stdoutColumns : DEFAULT_COMMAND_PRESENTATION_COLUMNS);
  return { isFullscreen, columns };
}

function buildShortCircuitedSlashCommandResult(
  text: string | undefined,
  metaContext: readonly string[],
  opts: {
    command: Command;
    args: string;
    plugin?: string;
    precedingInputBlocks: ContentBlockParam[];
    uuid?: string;
    isNonInteractiveSession: boolean;
  },
): SlashCommandResult {
  const { command, args, plugin, precedingInputBlocks, uuid, isNonInteractiveSession } = opts;
  const useUserInputMessage = isNonInteractiveSession || precedingInputBlocks.length > 0;
  if (text === undefined && metaContext.length === 0 && !useUserInputMessage) {
    return {
      messages: [],
      shouldQuery: false,
      command,
    };
  }
  const displayArgs = command.isSensitive && args.trim() ? '***' : args;
  const formattedInput = formatCommandInput(command, displayArgs);
  const inputMessage = useUserInputMessage
    ? createUserMessage({
        content: prepareUserContent({
          inputString: formattedInput,
          precedingInputBlocks,
        }),
        uuid,
      })
    : createCommandInputMessage(formattedInput);
  return {
    messages: [
      inputMessage,
      ...(text === undefined
        ? []
        : [
            createCommandInputMessage(`<local-command-stdout>${text}</local-command-stdout>`, {
              commandRun: slashCommandRun(command, args, { plugin }),
            }),
          ]),
      ...metaContext.map(entry => createUserMessage({ content: entry, isMeta: true })),
    ],
    shouldQuery: false,
    command,
    resultText: text,
    ...(metaContext.length > 0 && { metaTexts: metaContext }),
  };
}

function getLocalCommandTagFromMessage(msg: Message): 'local-command-stdout' | 'local-command-stderr' | undefined {
  if (isSystemLocalCommandMessage(msg) && typeof msg.content === 'string') {
    if (msg.content.startsWith('<local-command-stdout>')) return 'local-command-stdout';
    if (msg.content.startsWith('<local-command-stderr>')) return 'local-command-stderr';
  }
  const userContent = msg.type === 'user' && !msg.isMeta ? msg.message?.content : undefined;
  if (typeof userContent === 'string') {
    if (userContent.startsWith('<local-command-stdout>')) return 'local-command-stdout';
    if (userContent.startsWith('<local-command-stderr>')) return 'local-command-stderr';
  }
  return undefined;
}

/**
 * Official 2.1.333 (#340, gold `Wo`): When a command answer is rewritten,
 * `commandRun.plugin` names ONLY the plugin that wrote the new text (dropping
 * any previous plugin attribution when `plugin` is omitted).
 */
export function retellSlashCommandResult(
  ran: SlashCommandResult,
  rewritten: { text?: string; plugin?: string; context?: readonly string[] },
): SlashCommandResult | undefined {
  if (ran.shouldQuery || ran.nextInput !== undefined) {
    return undefined;
  }
  const isPluginRegisteredLocal = ran.command.type === 'local' && ran.command.loadedFrom === 'plugin';
  let messages = ran.messages;
  if (rewritten.text !== undefined) {
    const idx =
      ran.resultText === undefined && !isPluginRegisteredLocal
        ? -1
        : messages.findIndex(msg => getLocalCommandTagFromMessage(msg) !== undefined);
    if (idx === -1) {
      return undefined;
    }
    const existing = messages[idx]!;
    const tag = getLocalCommandTagFromMessage(existing) ?? 'local-command-stdout';
    const existingRun = isSystemLocalCommandMessage(existing)
      ? (existing.commandRun as LocalCommandRun | undefined)
      : undefined;
    const nextCommandRun =
      existingRun !== undefined
        ? {
            command: existingRun.command,
            args: existingRun.args,
            ...(rewritten.plugin !== undefined ? { plugin: rewritten.plugin } : {}),
          }
        : undefined;
    const replacement = isSystemLocalCommandMessage(existing)
      ? createCommandInputMessage(`<${tag}>${rewritten.text}</${tag}>`, {
          ...(nextCommandRun !== undefined ? { commandRun: nextCommandRun } : {}),
          ...(existing.isDisplayOnly !== undefined ? { isDisplayOnly: existing.isDisplayOnly } : {}),
        })
      : createUserMessage({ content: `<${tag}>${rewritten.text}</${tag}>` });
    messages = messages.with(idx, replacement);
  }
  if (rewritten.context !== undefined) {
    const hasStdoutOrMeta =
      ran.metaTexts !== undefined ||
      isPluginRegisteredLocal ||
      messages.some(msg => getLocalCommandTagFromMessage(msg) !== undefined);
    if (!hasStdoutOrMeta) {
      return undefined;
    }
    const priorCounts = new Map<string, number>();
    for (const entry of ran.metaTexts ?? []) {
      priorCounts.set(entry, (priorCounts.get(entry) ?? 0) + 1);
    }
    messages = [
      ...messages.filter(msg => {
        const content =
          msg.type === 'user' && msg.isMeta && typeof msg.message.content === 'string'
            ? msg.message.content
            : undefined;
        const count = content === undefined ? 0 : (priorCounts.get(content) ?? 0);
        if (content === undefined || count === 0) return true;
        priorCounts.set(content, count - 1);
        return false;
      }),
      ...rewritten.context.map(entry => createUserMessage({ content: entry, isMeta: true })),
    ];
  }
  const finalMetaTexts = rewritten.context ?? ran.metaTexts;
  return {
    ...ran,
    messages,
    resultText: rewritten.text ?? ran.resultText,
    ...(finalMetaTexts !== undefined && { metaTexts: finalMetaTexts }),
  };
}

// Poll interval and deadline for MCP settle before launching a background
// forked subagent. MCP servers typically connect within 1-3s of startup;
// 10s headroom covers slow SSE handshakes.
const MCP_SETTLE_POLL_MS = 200;
const MCP_SETTLE_TIMEOUT_MS = 10_000;

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === 'test';
}

function assertBackgroundForkedSlashCommandTestOverrideAllowed(): void {
  if (!isTestRuntime()) {
    throw new Error(
      'ToolUseContext.options.allowBackgroundForkedSlashCommands is test-only and cannot be enabled outside NODE_ENV=test.',
    );
  }
}

/**
 * Executes a slash command with context: fork in a sub-agent.
 */
async function executeForkedSlashCommand(
  command: CommandBase & PromptCommand,
  args: string,
  context: ProcessUserInputContext,
  precedingInputBlocks: ContentBlockParam[],
  setToolJSX: SetToolJSXFn,
  canUseTool: CanUseToolFn,
  autonomy?: QueuedCommand['autonomy'],
): Promise<SlashCommandResult> {
  const agentId = createAgentId();

  const pluginMarketplace = command.pluginInfo
    ? parsePluginIdentifier(command.pluginInfo.repository).marketplace
    : undefined;
  logEvent('tengu_slash_command_forked', {
    command_name: command.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    invocation_trigger: 'user-slash' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...(command.pluginInfo && {
      _PROTO_plugin_name: command.pluginInfo.pluginManifest.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
      ...(pluginMarketplace && {
        _PROTO_marketplace_name: pluginMarketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
      }),
      ...buildPluginCommandTelemetryFields(command.pluginInfo),
    }),
  });

  const appState = await context.getAppState();
  const allowBackgroundForkedSlashCommands = context.options.allowBackgroundForkedSlashCommands === true;
  if (allowBackgroundForkedSlashCommands) {
    assertBackgroundForkedSlashCommandTestOverrideAllowed();
  }
  let canRunBackgroundForkedSlashCommand = false;
  if (appState.kairosEnabled) {
    if (feature('KAIROS')) {
      canRunBackgroundForkedSlashCommand = true;
    } else if (allowBackgroundForkedSlashCommands) {
      canRunBackgroundForkedSlashCommand = true;
    }
  }
  const forceSyncFork =
    // Non-interactive / disable-bg handled inside shouldBackgroundForkedSkill
    false;
  const backgroundDisabledByEnv = isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS);
  // Official 2.1.337 #312: align slash-command forked-skill backgrounding parity
  // with SkillTool (Desktop / Cloud / Remote Control first-party background support).
  const allowPlatformBackground = canRunSkillInBackgroundNow(command, {
    isFirstPartyProvider: getAPIProvider() === 'firstParty',
    isDesktopOrCloudOrRemoteControl:
      isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) || getClientType() === 'claude-desktop' || isReplBridgeActive(),
  });
  const background =
    !forceSyncFork &&
    !backgroundDisabledByEnv &&
    (shouldBackgroundForkedSkill(command, forceSyncFork) || allowPlatformBackground);
  const {
    skillContent,
    modifiedGetAppState,
    baseAgent,
    promptMessages,
    availableTools,
    webFetchReadmissionAllowed,
    contextLayers,
    recordInvocation,
    forkReadFileState,
  } = await prepareForkedCommandContext(command, args, context, {
    replaceCommandRules: true,
    replaceDenyRules: !background,
    deferInvocationRecording: background || canRunBackgroundForkedSlashCommand,
    // Gold sNt `g?.extractAttachments && !Lje` — slash passes collector when
    // the caller waits in-line; background fork skips (SkillTool omits it).
    ...(!background && !canRunBackgroundForkedSlashCommand
      ? {
          extractAttachments: (skillContent, ctx) =>
            getAttachmentMessages(skillContent, ctx, null, [], ctx.messages, 'repl_main_thread', {
              skipSkillDiscovery: true,
              skipAtMentions: false,
              // Official 2.1.334 (#478): skill/slash prompt extraction only
              // resolves @-mentions and nested memory — never re-emit
              // agent_listing_delta or mcp_instructions_delta.
              inputMentionsOnly: true,
            }),
        }
      : {}),
  });
  const permissionLayers =
    contextLayers.length > 0 ? [...(context.permissionLayers ?? []), ...contextLayers] : context.permissionLayers;

  // Gold `O=e.getEffort?.(s,o)??e.getDefaultEffort?.(s,o)?.value??e.effort`
  const resolvedEffort = resolveSkillEffort(command, args, context);
  const agentDefinition = resolvedEffort !== undefined ? { ...baseAgent, effort: resolvedEffort } : baseAgent;

  logForDebugging(`Executing forked slash command /${command.name} with agent ${agentDefinition.agentType}`);

  // densable 2.1.218 Cvo/wvo: context:fork skills default to background agents
  // (task-notification on complete). Opt out with frontmatter `background: false`.
  // KAIROS/assistant path below remains a separate fire-and-forget re-enqueue
  // loop for scheduled tasks (meta prompt + autonomy finalize).
  if (
    background &&
    // KAIROS path owns autonomy re-enqueue; skip double-bg when that wins.
    !canRunBackgroundForkedSlashCommand
  ) {
    const setAppState = context.setAppStateForTasks ?? context.setAppState;
    try {
      const launched = await launchBackgroundForkedSkill({
        agentId,
        agentDefinition,
        command,
        description: `/${getCommandName(command)} ${args}`.trim(),
        prompt: skillContent,
        promptMessages,
        context: {
          ...context,
          getAppState: modifiedGetAppState,
          permissionLayers,
        },
        canUseTool,
        getAppState: modifiedGetAppState,
        setAppState,
        availableTools,
        webFetchReadmissionAllowed,
        readFileState: forkReadFileState,
        recordInvocationOnSuccess: recordInvocation,
      });
      if (launched) {
        const stdout = `Running in the background as @${launched.name}`;
        const marker = formatForkedSkillLaunchMarker({
          agentId: launched.agentId,
          skillName: command.name,
          description: `/${getCommandName(command)} ${args}`.trim(),
        });
        return {
          messages: [
            createUserMessage({
              content: prepareUserContent({
                inputString: `/${getCommandName(command)} ${args}`.trim(),
                precedingInputBlocks,
              }),
            }),
            createUserMessage({
              content: `<local-command-stdout>${stdout}</local-command-stdout>\n${marker}`,
            }),
          ],
          shouldQuery: false,
          command,
          resultText: stdout,
        };
      }
      // Official: live-duplicate → T() then fall through to sync
      recordInvocation();
      // null = live-duplicate → fall through to sync path
    } catch (err) {
      if (context.abortController.signal.aborted) {
        return {
          messages: [
            createUserMessage({
              content: prepareUserContent({
                inputString: `/${getCommandName(command)} ${args}`.trim(),
                precedingInputBlocks,
              }),
            }),
            createUserInterruptionMessage({ toolUse: false }),
          ],
          shouldQuery: false,
          command,
        };
      }
      return {
        messages: [
          createUserMessage({
            content: prepareUserContent({
              inputString: `/${getCommandName(command)} ${args}`.trim(),
              precedingInputBlocks,
            }),
          }),
          createUserMessage({
            content: `<local-command-stderr>${err instanceof Error ? err.message : String(err)}</local-command-stderr>`,
          }),
        ],
        shouldQuery: false,
        command,
      };
    }
  }

  // Assistant mode: fire-and-forget. Launch subagent in background, return
  // immediately, re-enqueue the result as an isMeta prompt when done.
  // Without this, N scheduled tasks on startup = N serial (subagent + main
  // agent turn) cycles blocking user input. With this, N subagents run in
  // parallel and results trickle into the queue as they finish.
  //
  // Gated on kairosEnabled (not CLAUDE_CODE_BRIEF) because the closed loop
  // depends on assistant-mode invariants: scheduled_tasks.json exists,
  // the main agent knows to pipe results through SendUserMessage, and
  // isMeta prompts are hidden. Outside assistant mode, context:fork commands
  // are user-invoked skills that default to densable bg above; KAIROS keeps
  // the scheduled-task re-enqueue path.
  if (canRunBackgroundForkedSlashCommand) {
    recordInvocation();
    // Standalone abortController — background subagents survive main-thread
    // ESC (same policy as AgentTool's async path). They're cron-driven; if
    // killed mid-run they just re-fire on the next schedule.
    const bgAbortController = createAbortController();
    const commandName = getCommandName(command);

    // Workload: handlePromptSubmit wraps the entire turn in runWithWorkload
    // (AsyncLocalStorage). ALS context is captured when this `void` fires
    // and survives every await inside — isolated from the parent's
    // continuation. The detached closure's runAgent calls see the cron tag
    // automatically. We still capture the value here ONLY for the
    // re-enqueued result prompt below: that second turn runs in a fresh
    // handlePromptSubmit → fresh runWithWorkload boundary (which always
    // establishes a new context, even for `undefined`) → so it needs its
    // own QueuedCommand.workload tag to preserve attribution.
    const spawnTimeWorkload = getWorkload();

    // Re-enter the queue as a hidden prompt. isMeta: hides from queue
    // preview + placeholder + transcript. skipSlashCommands: prevents
    // re-parsing if the result text happens to start with '/'. When
    // drained, this triggers a main-agent turn that sees the result and
    // decides whether to SendUserMessage. Propagate workload so that
    // second turn is also tagged.
    const enqueueResult = (value: string): void =>
      enqueuePendingNotification({
        value,
        mode: 'prompt',
        priority: 'later',
        isMeta: true,
        skipSlashCommands: true,
        workload: spawnTimeWorkload,
      });
    const finalizeDeferredAutonomyRunCompleted = async (): Promise<void> => {
      if (!autonomy?.runId) {
        return;
      }
      const nextCommands = await finalizeAutonomyRunCompleted({
        runId: autonomy.runId,
        rootDir: autonomy.rootDir,
        priority: 'later',
        workload: spawnTimeWorkload,
      });
      for (const nextCommand of nextCommands) {
        enqueue(nextCommand);
      }
    };
    const finalizeDeferredAutonomyRunFailed = async (error: unknown): Promise<void> => {
      if (!autonomy?.runId) {
        return;
      }
      await finalizeAutonomyRunFailed({
        runId: autonomy.runId,
        rootDir: autonomy.rootDir,
        error: error instanceof Error ? error.message : String(error),
      });
    };

    void (async () => {
      // Wait for MCP servers to settle. Scheduled tasks fire at startup and
      // all N drain within ~1ms (since we return immediately), capturing
      // context.options.tools before MCP connects. The sync path
      // accidentally avoided this — tasks serialized, so task N's drain
      // happened after task N-1's 30s run, by which time MCP was up.
      // Poll until no 'pending' clients remain, then refresh.
      const deadline = Date.now() + MCP_SETTLE_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const s = context.getAppState();
        if (!s.mcp.clients.some(c => c.type === 'pending')) break;
        await sleep(MCP_SETTLE_POLL_MS);
      }
      const freshTools = context.options.refreshTools?.() ?? context.options.tools;

      const agentMessages: Message[] = [];
      for await (const message of runAgent({
        agentDefinition,
        promptMessages,
        toolUseContext: {
          ...context,
          getAppState: modifiedGetAppState,
          permissionLayers,
          abortController: bgAbortController,
        },
        canUseTool,
        isAsync: true,
        querySource: 'agent:custom',
        model: command.model as ModelAlias | undefined,
        availableTools: freshTools,
        override: { agentId, readFileState: forkReadFileState },
      })) {
        if (isRunAgentSpinnerMode(message)) continue;
        agentMessages.push(message);
      }
      const resultText = extractResultText(agentMessages, 'Command completed');
      logForDebugging(`Background forked command /${commandName} completed (agent ${agentId})`);
      // Enqueue the worker's result before finalizing the autonomy run so the
      // <scheduled-task-result> notification is observed before any follow-up
      // autonomy commands the finalizer enqueues at the same priority. Without
      // this ordering, both land at `priority: 'later'` and the next autonomy
      // step can run before the main thread sees this worker's output.
      enqueueResult(`<scheduled-task-result command="/${commandName}">\n${resultText}\n</scheduled-task-result>`);
      // The slash command itself succeeded; an error from the finalize call
      // must not surface as a contradictory <scheduled-task-result status="failed">
      // via the outer catch below. Log it locally and stop.
      try {
        await finalizeDeferredAutonomyRunCompleted();
      } catch (finalizeError) {
        logError(finalizeError);
      }
    })().catch(async err => {
      logError(err);
      enqueueResult(
        `<scheduled-task-result command="/${commandName}" status="failed">\n${err instanceof Error ? err.message : String(err)}\n</scheduled-task-result>`,
      );
      await finalizeDeferredAutonomyRunFailed(err);
    });

    // Nothing to render, nothing to query — the background runner re-enters
    // the queue on its own schedule.
    return {
      messages: [],
      shouldQuery: false,
      command,
      deferAutonomyCompletion: Boolean(autonomy?.runId),
    };
  }

  // Collect messages from the forked agent
  const agentMessages: Message[] = [];

  // Build progress messages for the agent progress UI
  const progressMessages: ProgressMessage<AgentProgress>[] = [];
  const parentToolUseID = `forked-command-${command.name}`;
  let toolUseCounter = 0;

  // Helper to create a progress message from an agent message
  const createProgressMessage = (message: AssistantMessage | NormalizedUserMessage): ProgressMessage<AgentProgress> => {
    toolUseCounter++;
    return {
      type: 'progress',
      data: {
        message,
        type: 'agent_progress',
        prompt: skillContent,
        agentId,
      },
      parentToolUseID,
      toolUseID: `${parentToolUseID}-${toolUseCounter}`,
      timestamp: new Date().toISOString(),
      uuid: randomUUID(),
    };
  };

  // Helper to update progress display using agent progress UI
  const updateProgress = (): void => {
    setToolJSX({
      jsx: renderToolUseProgressMessage(progressMessages, {
        tools: context.options.tools,
        verbose: false,
      }),
      shouldHidePromptInput: false,
      shouldContinueAnimation: true,
      showSpinner: true,
    });
  };

  // Show initial "Initializing…" state
  updateProgress();

  // Run the sub-agent
  try {
    for await (const message of runAgent({
      agentDefinition,
      promptMessages,
      toolUseContext: {
        ...context,
        getAppState: modifiedGetAppState,
        permissionLayers,
      },
      canUseTool,
      isAsync: false,
      querySource: 'agent:custom',
      model: command.model as ModelAlias | undefined,
      availableTools,
      webFetchReadmissionAllowed,
      override: { readFileState: forkReadFileState },
    })) {
      if (isRunAgentSpinnerMode(message)) continue;
      agentMessages.push(message);
      const normalizedNew = normalizeMessages([message]);

      // Add progress message for assistant messages (which contain tool uses)
      if (message.type === 'assistant') {
        // Increment token count in spinner for assistant messages
        const contentLength = getAssistantMessageContentLength(message as AssistantMessage);
        if (contentLength > 0) {
          context.setResponseLength(len => len + contentLength);
        }

        const normalizedMsg = normalizedNew[0];
        if (normalizedMsg && normalizedMsg.type === 'assistant') {
          progressMessages.push(createProgressMessage(message as AssistantMessage));
          updateProgress();
        }
      }

      // Add progress message for user messages (which contain tool results)
      if (message.type === 'user') {
        const normalizedMsg = normalizedNew[0];
        if (normalizedMsg && normalizedMsg.type === 'user') {
          progressMessages.push(createProgressMessage(normalizedMsg as AssistantMessage));
          updateProgress();
        }
      }
    }
  } finally {
    // Clear the progress display
    setToolJSX(null);
  }

  let resultText = extractResultText(agentMessages, 'Command completed');
  // Official 2.1.328 #664 / #665: apply command-specific foreground fork result
  // formatter (including `/code-review` severity-badged JSON findings formatter).
  const formatForegroundForkResult = (
    command as PromptCommand & {
      formatForegroundForkResult?: (text: string, opts?: { args?: string; model?: string }) => string;
    }
  ).formatForegroundForkResult;
  if (typeof formatForegroundForkResult === 'function') {
    try {
      resultText = formatForegroundForkResult(resultText, {
        args,
        model: context.options.mainLoopModel,
      });
    } catch (err) {
      logError(err);
    }
  } else if (command.name === 'code-review') {
    try {
      const hideSeverities = resolveFallbackCodeReviewHiddenSeverities(args, context.options.mainLoopModel);
      resultText = formatCodeReviewForegroundForkResult(resultText, { hideSeverities });
    } catch (err) {
      logError(err);
    }
  }

  logForDebugging(`Forked slash command /${command.name} completed with agent ${agentId}`);

  // Prepend debug log for ant users so it appears inside the command output
  if (process.env.USER_TYPE === 'ant') {
    resultText = `[ANT-ONLY] API calls: ${getDisplayPath(getDumpPromptsPath(agentId))}\n${resultText}`;
  }

  // Return the result as a user message (simulates the agent's output)
  const messages: UserMessage[] = [
    createUserMessage({
      content: prepareUserContent({
        inputString: `/${getCommandName(command)} ${args}`.trim(),
        precedingInputBlocks,
      }),
    }),
    createUserMessage({
      content: `<local-command-stdout>\n${resultText}\n</local-command-stdout>`,
    }),
  ];

  return {
    messages,
    shouldQuery: false,
    command,
    resultText,
  };
}

/**
 * Determines if a string looks like a valid command name.
 * Valid command names only contain letters, numbers, colons, hyphens, and underscores.
 *
 * @param commandName - The potential command name to check
 * @returns true if it looks like a command name, false if it contains non-command characters
 */
export function looksLikeCommand(commandName: string): boolean {
  // densable 2.1.246 #29 cn — must start with [A-Za-z0-9_], then [A-Za-z0-9:_-]*.
  // `/--…` is a prompt, not an unknown slash command.
  // Official 2.1.352 (#316): allow Unicode letters, numbers, and combining marks.
  return /^[\p{L}\p{N}\p{M}_][\p{L}\p{N}\p{M}:_-]*$/u.test(commandName);
}

/** densable `cie` — skillOverrides "off" hides from Did-you-mean. */
function isSlashCommandOff(cmd: Command): boolean {
  try {
    const settings = getInitialSettings();
    return isSkillFullyDisabledByOverride(
      resolveSkillOverrideMode(cmd, {
        skillOverrides: settings.skillOverrides,
        settingsDisableBundledSkills: settings.disableBundledSkills,
      }),
    );
  } catch {
    return false;
  }
}

/** densable `pe("cmd_dispatch", errorCode)` → tengu_feature_bad. */
function logCmdDispatch(
  errorCode:
    | 'cmd_parse_failed'
    | 'cmd_unknown'
    | 'cmd_unavailable_headless'
    | 'cmd_prompt_aborted'
    | 'cmd_prompt_submit_hook_blocked'
    | 'cmd_prompt_submit_hook_stopped',
): void {
  logEvent('tengu_feature_bad', {
    feature_name: 'cmd_dispatch' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    error_code: errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  });
}

/** densable `m(O4(name), "cmd_hook_blocked")` — Ze first-command block. */
function logCmdHookBlocked(commandName: string): void {
  const feature = builtInCommandNames().has(commandName) ? commandName : 'custom';
  logEvent('tengu_feature_bad', {
    feature_name: `cmd_${feature}` as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    error_code: 'cmd_hook_blocked' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  });
}

export type ProcessSlashCommandExtras = {
  ideSelection?: IDESelection;
  isMeta?: boolean;
  permissionMode?: PermissionMode;
  pastedContents?: Record<number, PastedContent>;
  taskDelivery?: unknown;
};

const UNKNOWN_COMMAND_FALLBACK_KILLSWITCH = 'tengu_polished_quill_killswitch';
const UNKNOWN_COMMAND_FALLBACK_MAX_NAMES = 40;
const UNKNOWN_COMMAND_TOKEN_MAX_LEN = 256;

/** Official 2.1.328 (`ajt` in `chunk@283042831.js`): safe slash token for fallback note. */
function isSafeUnknownCommandToken(value: string): boolean {
  return value.length <= UNKNOWN_COMMAND_TOKEN_MAX_LEN && /^[A-Za-z0-9_:.-]+$/.test(value);
}

type UnknownCommandFallbackPayload = {
  type: 'unknown_command_fallback';
  commandName?: string;
  suggestion?: string;
  availableCommandNames: string[];
  availableCommandCount: number;
  reservedName?: boolean;
};

async function processSlashCommandBody(
  inputString: string,
  precedingInputBlocks: ContentBlockParam[],
  imageContentBlocks: ContentBlockParam[],
  attachmentMessages: AttachmentMessage[],
  context: ProcessUserInputContext,
  setToolJSX: SetToolJSXFn,
  uuid?: string,
  isAlreadyProcessing?: boolean,
  canUseTool?: CanUseToolFn,
  autonomy?: QueuedCommand['autonomy'],
  /** densable modelScheduledOrigin — threaded into prompt skill context. */
  modelScheduledOrigin?: boolean,
  /** densable `g` — WGw `submissionOrigin`. */
  submissionOrigin?: { kind?: string },
  /** densable yn st — ELt wakeup_source on tengu_input_command. */
  wakeupSource?: string,
  /** densable yn pt — ELt host_initiator on tengu_input_command. */
  hostInitiator?: unknown,
  checkLine?: SlashLineCheckFn,
  /** Official 2.1.327 #397: preserve pasted image IDs when `/` input falls back to a regular prompt (e.g. `/tmp/a.txt`). */
  imagePasteIds: number[] = [],
  extras?: ProcessSlashCommandExtras,
): Promise<ProcessUserInputBaseResult> {
  // Official 2.1.328 (`y` in `chunk@319394973.js:18100`): fallback to regular
  // user prompt preserving permissionMode, isMeta, origin, markPastedTextForModel,
  // taskDelivery, pasted images, and optional prompt attachment extraction.
  const fallbackToPrompt = async (
    extraAttachments: UnknownCommandFallbackPayload[] = [],
    fallbackText: string = inputString,
    extractPromptAttachments = true,
  ): Promise<ProcessUserInputBaseResult> => {
    const promptId = randomUUID();
    setPromptId(promptId);
    logEvent('tengu_input_prompt', {});
    void logOTelEvent('user_prompt', {
      prompt_length: String(fallbackText.length),
      prompt: redactIfDisabled(fallbackText),
      'prompt.id': promptId,
    });
    let effectiveText = fallbackText;
    if (!extras?.isMeta && extras?.pastedContents) {
      const { markPastedTextForModel } = await import('./processUserInput.js');
      const marked = markPastedTextForModel(fallbackText, extras.pastedContents);
      if (typeof marked === 'string') {
        effectiveText = marked;
      }
    }
    const fallbackContent =
      imageContentBlocks.length > 0
        ? [...precedingInputBlocks, { type: 'text' as const, text: effectiveText }, ...imageContentBlocks]
        : prepareUserContent({ inputString: effectiveText, precedingInputBlocks });
    const userMsg = createUserMessage({
      content: fallbackContent,
      uuid,
      imagePasteIds: imagePasteIds.length > 0 ? imagePasteIds : undefined,
      permissionMode: extras?.permissionMode,
      isMeta: extras?.isMeta || undefined,
      origin: submissionOrigin as MessageOrigin | undefined,
    });
    if (extras?.taskDelivery !== undefined) {
      (userMsg as { taskDelivery?: unknown }).taskDelivery = extras.taskDelivery;
    }
    return {
      messages: [
        userMsg,
        ...attachmentMessages,
        ...extraAttachments.map(att => createAttachmentMessage(att as unknown as Attachment)),
      ],
      shouldQuery: true,
      ...(extractPromptAttachments && { extractPromptAttachments: true }),
    };
  };

  // Official 2.1.326 #130: rewrite `/<builtin> --help` -> `/help <builtin>` and
  // `/help <answersHelp>` -> `/<cmd> --help` before dispatching the command.
  const effectiveInput = rewriteSlashHelpInvocation(inputString, context.options.commands);
  const parsed = parseSlashCommand(effectiveInput);
  if (!parsed) {
    logEvent('tengu_input_slash_missing', {});
    // Official 2.1.328 (`chunk@319394973.js:18720`): in `-p` / non-interactive
    // mode, unparseable leading `/` falls back to a regular prompt query.
    if (context.options.isNonInteractiveSession) {
      return fallbackToPrompt([], inputString, true);
    }
    logCmdDispatch('cmd_parse_failed');
    const errorMessage = 'Commands are in the form `/command [args]`';
    return {
      messages: [
        createSyntheticUserCaveatMessage(),
        ...attachmentMessages,
        createUserMessage({
          content: prepareUserContent({
            inputString: errorMessage,
            precedingInputBlocks,
          }),
        }),
      ],
      shouldQuery: false,
      resultText: errorMessage,
    };
  }

  let { commandName, args: parsedArgs } = parsed;
  const { isMcp } = parsed;

  // densable: `if(C&&!UD(C))C=void 0` — disabled command is missing.
  let foundCommand = findCommand(commandName, context.options.commands);
  let resolvedCommand = foundCommand && isCommandEnabled(foundCommand) ? foundCommand : undefined;
  // Official 2.1.328 (`chunk@319394973.js:19110`): resolve space-separated
  // colon subcommands (`/ns sub` -> `ns:sub`) for all slash commands.
  if (!resolvedCommand && !isMcp && parsedArgs.trim()) {
    const trimmedArgs = parsedArgs.trimStart();
    const wsIdx = trimmedArgs.search(/\s/);
    const firstToken = wsIdx === -1 ? trimmedArgs : trimmedArgs.slice(0, wsIdx);
    const colonName = `${commandName}:${firstToken}`;
    const colonFound = findCommand(colonName, context.options.commands);
    if (colonFound && isCommandEnabled(colonFound)) {
      foundCommand = colonFound;
      resolvedCommand = colonFound;
      commandName = colonName;
      parsedArgs = wsIdx === -1 ? '' : trimmedArgs.slice(wsIdx + 1).trimStart();
    }
  }

  const sanitizedCommandName = isMcp ? 'mcp' : !builtInCommandNames().has(commandName) ? 'custom' : commandName;

  if (!resolvedCommand) {
    // Check if this looks like a command name vs a file path or other input
    // Also check if it's an actual file path that exists
    let isFilePath = false;
    try {
      await getFsImplementation().stat(`/${commandName}`);
      isFilePath = true;
    } catch {
      // Not a file path — treat as command name
    }
    const isMcpTemplateUnmatched = commandName.includes('://');
    if ((looksLikeCommand(commandName) || isMcpTemplateUnmatched) && !isFilePath) {
      // Official 2.1.326 #262 (`xsa`): explain when a built-in command is off
      // due to API provider, sign-in, or an env var like DISABLE_TELEMETRY
      // instead of reporting "Unknown command".
      if (!context.options.isNonInteractiveSession) {
        const disabled = getDisabledCommandReason(commandName, context.options.commands);
        if (disabled) {
          logEvent('tengu_input_slash_invalid', {
            input_length: commandName.length,
            had_suggestion: false,
          });
          const echoArgs = !parsedArgs ? '' : disabled.command?.isSensitive ? '***' : parsedArgs;
          return {
            messages: [
              ...attachmentMessages,
              createSystemMessage(disabled.reason, 'warning'),
              ...(echoArgs && echoArgs !== '***'
                ? [createSystemMessage(`Args from /${commandName}: ${echoArgs}`, 'warning')]
                : []),
            ],
            shouldQuery: false,
            resultText: disabled.reason,
          };
        }
      }
      // densable print + shipped builtin name: report unavailable, do not fuzzy-run.
      if (context.options.isNonInteractiveSession && builtInCommandNames().has(commandName)) {
        const unavailable = `/${commandName} isn't available in this environment.`;
        logEvent('tengu_input_slash_invalid', {
          input_length: commandName.length,
          had_suggestion: false,
        });
        logCmdDispatch('cmd_unavailable_headless');
        const echoArgs = !parsedArgs ? '' : foundCommand?.isSensitive ? ' ***' : ` ${parsedArgs}`;
        return {
          messages: [
            ...attachmentMessages,
            createCommandInputMessage(`/${commandName}${echoArgs}`),
            createCommandInputMessage(`<local-command-stdout>${unavailable}</local-command-stdout>`),
          ],
          shouldQuery: false,
          resultText: unavailable,
        };
      }
      const visibleCommands = context.options.commands.filter(
        cmd => !cmd.isHidden && !isSlashCommandOff(cmd) && isCommandEnabled(cmd),
      );
      // Official 2.1.328 (`chunk@319394973.js:7663, 22400`): in `-p`
      // non-interactive mode (unless killswitch is set), unknown `/foo`
      // falls back to querying the model with `unknown_command_fallback`.
      const shouldFallbackToModel =
        Boolean(context.options.isNonInteractiveSession) &&
        !getFeatureValue_CACHED_MAY_BE_STALE(UNKNOWN_COMMAND_FALLBACK_KILLSWITCH, false);
      const suggestionPool = shouldFallbackToModel
        ? visibleCommands.filter(cmd => cmd.type === 'prompt' && !cmd.disableModelInvocation)
        : visibleCommands;
      const suggestion = suggestSlashCommand(
        commandName,
        suggestionPool.map(cmd => ({ name: getCommandName(cmd), aliases: cmd.aliases })),
        { maxEditDistance: 2 },
      );
      logEvent('tengu_input_slash_invalid', {
        input_length: commandName.length,
        is_mcp_template_unmatched: isMcpTemplateUnmatched,
        had_suggestion: Boolean(suggestion),
        suggestion_distance: suggestion ? slashCommandEditDistance(commandName, suggestion) : undefined,
        fallback_to_model: shouldFallbackToModel,
      });
      if (shouldFallbackToModel) {
        const fallbackAttachment: UnknownCommandFallbackPayload = {
          type: 'unknown_command_fallback',
          commandName: isSafeUnknownCommandToken(commandName) ? commandName : undefined,
          suggestion: suggestion !== undefined && isSafeUnknownCommandToken(suggestion) ? suggestion : undefined,
          availableCommandNames: suggestionPool
            .map(cmd => getCommandName(cmd))
            .filter(isSafeUnknownCommandToken)
            .slice(0, UNKNOWN_COMMAND_FALLBACK_MAX_NAMES),
          availableCommandCount: visibleCommands.length,
        };
        return fallbackToPrompt([fallbackAttachment], inputString, true);
      }
      logCmdDispatch('cmd_unknown');

      const unknownMessage = suggestion
        ? `Unknown command: /${commandName}. Did you mean /${suggestion}?`
        : `Unknown command: /${commandName}`;
      // densable: print echoes /cmd + local-command-stdout; interactive is warning.
      if (context.options.isNonInteractiveSession) {
        return {
          messages: [
            ...attachmentMessages,
            createCommandInputMessage(`/${commandName}${parsedArgs ? ` ${parsedArgs}` : ''}`),
            createCommandInputMessage(`<local-command-stdout>${unknownMessage}</local-command-stdout>`),
          ],
          shouldQuery: false,
          resultText: unknownMessage,
        };
      }
      return {
        messages: [
          ...attachmentMessages,
          createSystemMessage(unknownMessage, 'warning'),
          ...(parsedArgs ? [createSystemMessage(`Args from unknown skill: ${parsedArgs}`, 'warning')] : []),
        ],
        shouldQuery: false,
        resultText: unknownMessage,
      };
    }

    return fallbackToPrompt([], inputString, true);
  }

  // Track slash command usage for feature discovery

  const canonicalCommandName = getCommandName(resolvedCommand);
  const checkLineCache = new Map<string, Promise<SlashLineCheckResult>>();

  const runCoreSlashCommand = async (argsToRun: string): Promise<SlashCommandResult> => {
    const checkLineForArgs = checkLine
      ? async (): Promise<boolean> => {
          const existing = checkLineCache.get(argsToRun);
          const pending =
            existing ??
            checkLine({
              name: canonicalCommandName,
              args: parsedArgs,
              argsRanWith: argsToRun,
            });
          if (!existing) checkLineCache.set(argsToRun, pending);
          const resolved = await pending;
          return resolved.outcome?.kind === 'proceed';
        }
      : undefined;
    // Official 2.1.334 #2 (`chunk-j88wr9cf.js @23012`): stamp `skillInvokedBy`
    // (`'claude'` for model-scheduled turns, `'user'` for user-typed/SDK slash
    // commands, `undefined` → `'other'` for channel/system/unknown origins).
    const isUserOrSdkSlash =
      submissionOrigin === undefined &&
      (wakeupSource === undefined ||
        wakeupSource === 'typed' ||
        wakeupSource === 'queued' ||
        wakeupSource === 'sdk' ||
        wakeupSource === 'user');
    const resolvedSkillInvokedBy: 'user' | 'claude' | undefined = modelScheduledOrigin
      ? 'claude'
      : isUserOrSdkSlash
        ? 'user'
        : undefined;
    const contextWithSkillInvoker: ProcessUserInputContext = {
      ...context,
      skillInvokedBy: context.skillInvokedBy ?? resolvedSkillInvokedBy,
    };
    const ran = await getMessagesForSlashCommand(
      commandName,
      argsToRun,
      setToolJSX,
      contextWithSkillInvoker,
      precedingInputBlocks,
      imageContentBlocks,
      isAlreadyProcessing,
      canUseTool,
      uuid,
      autonomy,
      modelScheduledOrigin,
      submissionOrigin,
      checkLineForArgs,
      extras?.ideSelection,
    );
    const lineCheck = await checkLineCache.get(argsToRun);
    return lineCheck === undefined ? ran : { ...ran, lineCheck };
  };

  const hasCommandRunHook =
    hasMatchingFunctionHook('command.run', { command: canonicalCommandName }) ||
    (canonicalCommandName !== commandName && hasMatchingFunctionHook('command.run', { command: commandName }));

  const slashResult: SlashCommandResult = hasCommandRunHook
    ? await (async (): Promise<SlashCommandResult> => {
        type CoreCommandRunEntry = {
          args: string;
          ran: SlashCommandResult;
          text: string | undefined;
          context: readonly string[] | undefined;
        };
        const coreRuns: CoreCommandRunEntry[] = [];
        let coreThrown: { error: unknown } | undefined;
        const commandRunInput: Record<string, unknown> = {
          command: canonicalCommandName,
          args: parsedArgs,
          origin: resolveCommandRunOrigin(context, submissionOrigin, modelScheduledOrigin),
          presentation: resolveCommandRunPresentation(context),
        };
        let chainOut: unknown;
        try {
          chainOut = await runFunctionHookChain(
            'command.run',
            commandRunInput,
            async event => {
              const nextArgs = typeof event.args === 'string' ? event.args : parsedArgs;
              try {
                const ran = await runCoreSlashCommand(nextArgs);
                const text = ran.resultText;
                const metaContext = ran.metaTexts;
                const ref = coreRuns.push({
                  args: nextArgs,
                  ran,
                  text,
                  context: metaContext,
                });
                return {
                  ref,
                  text: text ?? '',
                  ...(metaContext !== undefined && { context: metaContext }),
                };
              } catch (err) {
                coreThrown = { error: err };
                throw err;
              }
            },
            undefined,
            undefined,
            {
              signal: context.abortController.signal,
              site: commandRunSite,
            },
          );
        } catch (err) {
          if (coreThrown !== undefined || isAbortError(err) || context.abortController.signal.aborted) {
            throw err;
          }
          logForDebugging(
            `command.run /${canonicalCommandName}: hook dispatch threw (${errorMessage(err)}); running command`,
          );
          return coreRuns.at(-1)?.ran ?? runCoreSlashCommand(parsedArgs);
        }

        const outRecord = isPlainRecord(chainOut) ? chainOut : {};
        const answeredText = typeof outRecord.text === 'string' ? outRecord.text : undefined;
        const answeredPlugin =
          typeof outRecord.plugin === 'string' && outRecord.plugin !== '' ? outRecord.plugin : undefined;
        const hasAnsweredContext = Array.isArray(outRecord.context);
        const answeredContext = hasAnsweredContext
          ? (outRecord.context as unknown[]).filter((item): item is string => typeof item === 'string' && item !== '')
          : [];
        const matchedByRef = typeof outRecord.ref === 'number' ? coreRuns[outRecord.ref - 1] : undefined;
        const coreEntry = matchedByRef ?? coreRuns.at(-1);

        if (!coreEntry) {
          return buildShortCircuitedSlashCommandResult(answeredText, answeredContext, {
            command: resolvedCommand,
            args: parsedArgs,
            plugin: answeredPlugin,
            precedingInputBlocks,
            uuid,
            isNonInteractiveSession: context.options.isNonInteractiveSession === true,
          });
        }

        const textUnchanged =
          answeredText === undefined || (matchedByRef !== undefined && answeredText === (matchedByRef.text ?? ''));
        const contextUnchanged = !hasAnsweredContext || pinValue(answeredContext) === pinValue(coreEntry.context ?? []);
        if (textUnchanged && contextUnchanged) {
          return coreEntry.ran;
        }
        const retold = retellSlashCommandResult(coreEntry.ran, {
          text: textUnchanged ? undefined : answeredText,
          plugin: textUnchanged ? undefined : answeredPlugin,
          context: contextUnchanged ? undefined : answeredContext,
        });
        if (!retold) {
          if (
            resolvedCommand.type === 'local' &&
            resolvedCommand.loadedFrom === 'plugin' &&
            !coreEntry.ran.shouldQuery &&
            coreEntry.ran.nextInput === undefined
          ) {
            return buildShortCircuitedSlashCommandResult(
              textUnchanged ? coreEntry.text : answeredText,
              contextUnchanged ? [...(coreEntry.context ?? [])] : answeredContext,
              {
                command: resolvedCommand,
                args: coreEntry.args,
                plugin: textUnchanged ? undefined : answeredPlugin,
                precedingInputBlocks,
                uuid,
                isNonInteractiveSession: context.options.isNonInteractiveSession === true,
              },
            );
          }
          logForDebugging(
            `command.run /${canonicalCommandName}: a hook's own answer after next() dropped; the command ran and its effect is not a record the answer can stand on`,
          );
          return coreEntry.ran;
        }
        return retold;
      })()
    : await runCoreSlashCommand(parsedArgs);

  const {
    messages: newMessages,
    shouldQuery: messageShouldQuery,
    allowedTools,
    disallowedTools,
    model,
    effort,
    command: returnedCommand,
    resultText,
    nextInput,
    submitNextInput,
    deferAutonomyCompletion,
    lineCheck,
    forkDispatched,
    ownPassCutShort,
  } = slashResult;

  // Local slash commands that skip messages
  if (newMessages.length === 0) {
    const eventData: Record<string, boolean | number | undefined> = {
      input: sanitizedCommandName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    };

    // Add plugin metadata if this is a plugin command
    if (returnedCommand.type === 'prompt' && returnedCommand.pluginInfo) {
      incrementPluginUsage(returnedCommand.pluginInfo.repository);
      const { pluginManifest, repository } = returnedCommand.pluginInfo;
      const { marketplace } = parsePluginIdentifier(repository);
      const isOfficial = isOfficialMarketplaceName(marketplace);
      // _PROTO_* routes to PII-tagged plugin_name/marketplace_name BQ columns
      // (unredacted, all users); plugin_name/plugin_repository stay in
      // additional_metadata as redacted variants for general-access dashboards.
      eventData._PROTO_plugin_name = pluginManifest.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED;
      if (marketplace) {
        eventData._PROTO_marketplace_name = marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED;
      }
      eventData.plugin_repository = (
        isOfficial ? repository : 'third-party'
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS;
      eventData.plugin_name = (
        isOfficial ? pluginManifest.name : 'third-party'
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS;
      if (isOfficial && pluginManifest.version) {
        eventData.plugin_version = pluginManifest.version as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS;
      }
      Object.assign(eventData, buildPluginCommandTelemetryFields(returnedCommand.pluginInfo));
    }

    logEvent('tengu_input_command', {
      ...eventData,
      ...inputPromptStampTelemetry({ wakeupSource, hostInitiator }),
      invocation_trigger: 'user-slash' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...(process.env.USER_TYPE === 'ant' && {
        skill_name: commandName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ...(returnedCommand.type === 'prompt' && {
          skill_source: returnedCommand.source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(returnedCommand.loadedFrom && {
          skill_loaded_from: returnedCommand.loadedFrom as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(returnedCommand.kind && {
          skill_kind: returnedCommand.kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
      }),
    });
    return {
      messages: [],
      shouldQuery: false,

      model,
      resultText,
      nextInput,
      submitNextInput,
      deferAutonomyCompletion,
      ...(lineCheck !== undefined && { lineCheck }),
      ...(forkDispatched && { forkDispatched }),
      ...(ownPassCutShort && { ownPassCutShort }),
    };
  }

  // For invalid commands, preserve both the user message and error
  if (
    newMessages.length === 2 &&
    newMessages[1]!.type === 'user' &&
    typeof newMessages[1]!.message.content === 'string' &&
    newMessages[1]!.message.content.startsWith('Unknown command:')
  ) {
    // Don't log as invalid if it looks like a common file path
    const looksLikeFilePath =
      inputString.startsWith('/var') || inputString.startsWith('/tmp') || inputString.startsWith('/private');

    if (!looksLikeFilePath) {
      logEvent('tengu_input_slash_invalid', {
        input_length: commandName.length,
        had_suggestion: false,
      });
      logCmdDispatch('cmd_unknown');
    }

    return {
      messages: [createSyntheticUserCaveatMessage(), ...newMessages],
      shouldQuery: messageShouldQuery,
      allowedTools,

      model,
    };
  }

  // A valid command
  const eventData: Record<string, boolean | number | undefined> = {
    input: sanitizedCommandName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  };

  // Add plugin metadata if this is a plugin command
  if (returnedCommand.type === 'prompt' && returnedCommand.pluginInfo) {
    incrementPluginUsage(returnedCommand.pluginInfo.repository);
    const { pluginManifest, repository } = returnedCommand.pluginInfo;
    const { marketplace } = parsePluginIdentifier(repository);
    const isOfficial = isOfficialMarketplaceName(marketplace);
    eventData._PROTO_plugin_name = pluginManifest.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED;
    if (marketplace) {
      eventData._PROTO_marketplace_name = marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED;
    }
    eventData.plugin_repository = (
      isOfficial ? repository : 'third-party'
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS;
    eventData.plugin_name = (
      isOfficial ? pluginManifest.name : 'third-party'
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS;
    if (isOfficial && pluginManifest.version) {
      eventData.plugin_version = pluginManifest.version as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS;
    }
    Object.assign(eventData, buildPluginCommandTelemetryFields(returnedCommand.pluginInfo));
  }

  logEvent('tengu_input_command', {
    ...eventData,
    invocation_trigger: 'user-slash' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...(process.env.USER_TYPE === 'ant' && {
      skill_name: commandName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...(returnedCommand.type === 'prompt' && {
        skill_source: returnedCommand.source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(returnedCommand.loadedFrom && {
        skill_loaded_from: returnedCommand.loadedFrom as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(returnedCommand.kind && {
        skill_kind: returnedCommand.kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
    }),
  });

  // Check if this is a compact result which handle their own synthetic caveat message ordering
  const isCompactResult = newMessages.length > 0 && newMessages[0] && isCompactBoundaryMessage(newMessages[0]);

  return {
    messages:
      messageShouldQuery || newMessages.every(isSystemLocalCommandMessage) || isCompactResult
        ? newMessages
        : [createSyntheticUserCaveatMessage(), ...newMessages],
    shouldQuery: messageShouldQuery,
    allowedTools,
    ...(disallowedTools?.length ? { disallowedTools } : {}),
    model,
    effort,
    resultText,
    nextInput,
    submitNextInput,
    deferAutonomyCompletion,
    ...(lineCheck !== undefined && { lineCheck }),
    ...(forkDispatched && { forkDispatched }),
    ...(ownPassCutShort && { ownPassCutShort }),
  };
}

/** densable `Ess` around ops — take the command.run waiter and settle. */
export async function processSlashCommand(
  inputString: string,
  precedingInputBlocks: ContentBlockParam[],
  imageContentBlocks: ContentBlockParam[],
  attachmentMessages: AttachmentMessage[],
  context: ProcessUserInputContext,
  setToolJSX: SetToolJSXFn,
  uuid?: string,
  isAlreadyProcessing?: boolean,
  canUseTool?: CanUseToolFn,
  autonomy?: QueuedCommand['autonomy'],
  modelScheduledOrigin?: boolean,
  submissionOrigin?: { kind?: string },
  wakeupSource?: string,
  hostInitiator?: unknown,
  checkLine?: SlashLineCheckFn,
  imagePasteIds: number[] = [],
  extras?: ProcessSlashCommandExtras,
): Promise<ProcessUserInputBaseResult> {
  using commandRun = wrapCommandRunWait(takeCommandRunWait(uuid));
  try {
    const result = await processSlashCommandBody(
      inputString,
      precedingInputBlocks,
      imageContentBlocks,
      attachmentMessages,
      context,
      setToolJSX,
      uuid,
      isAlreadyProcessing,
      canUseTool,
      autonomy,
      modelScheduledOrigin,
      submissionOrigin,
      wakeupSource,
      hostInitiator,
      checkLine,
      imagePasteIds,
      extras,
    );
    commandRun.settle({
      text: result.resultText,
      shouldQuery: result.shouldQuery,
    });
    return result;
  } catch (err) {
    commandRun.fail(err instanceof Error ? err : new Error(String(err)));
    throw err;
  }
}

/**
 * densable sdr — resolve first-arg subcommand redirect
 * (e.g. code-review `ultra` → ultrareview, remaining args preserved).
 */
export function resolveSlashSubcommand(
  command: Command,
  args: string,
): { targetName: string; consumedToken: string; remainingArgs: string } | null {
  if (!command.subcommands) return null;
  const r = args.trimStart();
  const n = r.search(/\s/);
  const token = n === -1 ? r : r.slice(0, n);
  if (!token) return null;
  const targetName = command.subcommands[token.toLowerCase()];
  if (targetName === undefined) return null;
  const remainingArgs = (n === -1 ? '' : r.slice(n + 1).trimStart()).trim();
  // densable yen @195499142 — bare-only tokens do not redirect with extra args.
  if (command.subcommandsBareOnly && remainingArgs !== '') return null;
  return { targetName, consumedToken: token, remainingArgs };
}

async function getMessagesForSlashCommand(
  commandName: string,
  args: string,
  setToolJSX: SetToolJSXFn,
  context: ProcessUserInputContext,
  precedingInputBlocks: ContentBlockParam[],
  imageContentBlocks: ContentBlockParam[],
  _isAlreadyProcessing?: boolean,
  canUseTool?: CanUseToolFn,
  uuid?: string,
  autonomy?: QueuedCommand['autonomy'],
  /** densable modelScheduledOrigin — threaded into prompt skill context. */
  modelScheduledOrigin?: boolean,
  /** densable `g` — WGw `submissionOrigin`. */
  submissionOrigin?: { kind?: string },
  /** Official 2.1.325 (#731): pre-expansion UserPromptSubmit / prompt.submit check. */
  checkLine?: () => Promise<boolean>,
  /** Official 2.1.328 (`chunk@319394973.js:48800`): non-diff IDE selection for prompt slash commands. */
  ideSelection?: IDESelection,
): Promise<SlashCommandResult> {
  let resolvedName = commandName;
  let resolvedArgs = args;
  let command = getCommand(commandName, context.options.commands);

  // densable sdr: /code-review ultra → /ultrareview <remaining>
  const sub = resolveSlashSubcommand(command, args);
  if (sub) {
    try {
      const target = getCommand(sub.targetName, context.options.commands);
      if (target && isCommandEnabled(target)) {
        resolvedName = sub.targetName;
        resolvedArgs = sub.remainingArgs;
        command = target;
      }
    } catch {
      // Target not registered / disabled — fall through to original command
      // (getPrompt will surface ultraFallback local note).
    }
  }

  // Official IJ densable — skillOverrides "off" blocks slash invocation.
  try {
    const { getInitialSettings } = await import('../settings/settings.js');
    const settings = getInitialSettings();
    const mode = resolveSkillOverrideMode(command, {
      skillOverrides: settings.skillOverrides,
      settingsDisableBundledSkills: settings.disableBundledSkills,
    });
    if (isSkillFullyDisabledByOverride(mode)) {
      logEvent('tengu_input_slash_invalid', {
        input: 'cmd_skill_override_off' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      });
      const disabledMessage = `Skill "${commandName}" is disabled via skillOverrides. Re-enable it in /skills or remove the override from your settings to run it.`;
      return {
        messages: [
          createSyntheticUserCaveatMessage(),
          createUserMessage({
            content: prepareUserContent({
              inputString: disabledMessage,
              precedingInputBlocks,
            }),
          }),
          ...(args ? [createSystemMessage(`Args from disabled skill: ${args}`, 'warning')] : []),
        ],
        shouldQuery: false,
        resultText: disabledMessage,
        command,
      };
    }
  } catch {
    // Settings / residual helpers optional.
  }

  // Track skill usage for ranking (only for prompt commands that are user-invocable)
  if (command.type === 'prompt' && command.userInvocable !== false) {
    recordSkillUsage(resolvedName);
    const skillMarketplace = command.pluginInfo
      ? parsePluginIdentifier(command.pluginInfo.repository).marketplace
      : undefined;
    void logSkillActivatedOTelEvent({
      skillName: resolvedName,
      pluginName: command.pluginInfo?.pluginManifest.name,
      isOfficial:
        command.source === 'bundled' || (skillMarketplace !== undefined && isOfficialMarketplaceName(skillMarketplace)),
      source: command.source,
      trigger: 'user-slash',
    });
  }

  // Check if the command is user-invocable
  // Skills with userInvocable === false can only be invoked by the model via SkillTool
  if (command.userInvocable === false) {
    return {
      messages: [
        createUserMessage({
          content: prepareUserContent({
            inputString: `/${resolvedName}`,
            precedingInputBlocks,
          }),
        }),
        createUserMessage({
          content: `This skill can only be invoked by Claude, not directly by users. Ask Claude to use the "${resolvedName}" skill for you.`,
        }),
      ],
      shouldQuery: false,
      command,
    };
  }

  // densable sdr: use redirected args for dispatch
  const argsForDispatch = resolvedArgs;

  // Official 2.1.328 (`chunk@319394973.js:33000` `it`): short-circuit headless
  // `local-jsx` BEFORE `command.load()` so interactive UI modules never load in `-p`.
  if (command.type === 'local-jsx' && context.options.isNonInteractiveSession) {
    const headlessMessage = `/${getCommandName(command)} opens an interactive panel and isn't available in this environment. Run it from the Claude Code terminal instead.`;
    return {
      messages: [
        createCommandInputMessage(formatCommandInput(command, argsForDispatch)),
        createCommandInputMessage(`<local-command-stdout>${headlessMessage}</local-command-stdout>`),
      ],
      shouldQuery: false,
      command,
      resultText: headlessMessage,
    };
  }

  try {
    switch (command.type) {
      case 'local-jsx': {
        return new Promise<SlashCommandResult>(resolve => {
          let doneWasCalled = false;
          const onDone = (
            result?: string,
            options?: {
              display?: CommandResultDisplay | 'displayOnly';
              shouldQuery?: boolean;
              metaMessages?: string[];
              nextInput?: string;
              submitNextInput?: boolean;
              displayArgs?: string;
            },
          ) => {
            doneWasCalled = true;
            // If display is 'skip', don't add any messages to the conversation
            if (options?.display === 'skip') {
              void resolve({
                messages: [],
                shouldQuery: false,
                command,
                nextInput: options?.nextInput,
                submitNextInput: options?.submitNextInput,
              });
              return;
            }

            // Meta messages are model-visible but hidden from the user
            const metaMessages = (options?.metaMessages ?? []).map((content: string) =>
              createUserMessage({ content, isMeta: true }),
            );

            // In fullscreen the command just showed as a centered modal
            // pane — the transient notification is enough feedback. The
            // "❯ /config" + "⎿ dismissed" transcript entries are
            // type:system subtype:local_command (user-visible but NOT sent
            // to the model), so skipping them doesn't affect model context.
            // Outside fullscreen keep them so scrollback shows what ran.
            // Only skip "<Name> dismissed" modal-close notifications —
            // commands that early-exit before showing a modal (/rename,
            // /proactive) use display:system for actual
            // output that must reach the transcript.
            const skipTranscript =
              isFullscreenEnvEnabled() && typeof result === 'string' && result.endsWith(' dismissed');

            const breadcrumbArgs = options?.displayArgs ?? argsForDispatch;

            void resolve({
              messages:
                options?.display === 'system' || options?.display === 'displayOnly'
                  ? skipTranscript
                    ? metaMessages
                    : [
                        createCommandInputMessage(formatCommandInput(command, breadcrumbArgs), {
                          commandRun: slashCommandRun(command, breadcrumbArgs),
                        }),
                        createCommandInputMessage(`<local-command-stdout>${result}</local-command-stdout>`, {
                          commandRun: slashCommandRun(command, breadcrumbArgs),
                        }),
                        ...metaMessages,
                      ]
                  : [
                      createUserMessage({
                        content: prepareUserContent({
                          inputString: formatCommandInput(command, breadcrumbArgs),
                          precedingInputBlocks,
                        }),
                      }),
                      result
                        ? createUserMessage({
                            content: `<local-command-stdout>${result}</local-command-stdout>`,
                          })
                        : createUserMessage({
                            content: `<local-command-stdout>${NO_CONTENT_MESSAGE}</local-command-stdout>`,
                          }),
                      ...metaMessages,
                    ],
              shouldQuery: options?.shouldQuery ?? false,
              command,
              resultText: result,
              nextInput: options?.nextInput,
              submitNextInput: options?.submitNextInput,
              ...(metaMessages.length > 0 && { metaTexts: options?.metaMessages }),
            });
          };

          void command
            .load()
            .then(mod =>
              mod.call(
                onDone,
                {
                  ...context,
                  canUseTool,
                  // densable dispatchedAsImmediate: E$t(cmd, args)
                  dispatchedAsImmediate: isCommandImmediate(command, argsForDispatch, context.presentation ?? 'inline'),
                  submissionOrigin,
                },
                argsForDispatch,
              ),
            )
            .then(jsx => {
              if (jsx == null) return;
              if (context.options.isNonInteractiveSession) {
                void resolve({
                  messages: [],
                  shouldQuery: false,
                  command,
                });
                return;
              }
              // Guard: if onDone fired during mod.call() (early-exit path
              // that calls onDone then returns JSX), skip setToolJSX. This
              // chain is fire-and-forget — the outer Promise resolves when
              // onDone is called, so executeUserInput may have already run
              // its setToolJSX({clearLocalJSX: true}) before we get here.
              // Setting isLocalJSXCommand after clear leaves it stuck true,
              // blocking useQueueProcessor and TextInput focus.
              if (doneWasCalled) return;
              setToolJSX({
                jsx,
                shouldHidePromptInput: true,
                showSpinner: false,
                isLocalJSXCommand: true,
                // densable ARt — resolve function-form immediate with args
                isImmediate: isCommandImmediate(command, argsForDispatch, context.presentation ?? 'inline'),
              });
            })
            .catch(e => {
              // If load()/call() throws and onDone never fired, the outer
              // Promise hangs forever, leaving queryGuard stuck in
              // 'dispatching' and deadlocking the queue processor.
              logError(e);
              if (doneWasCalled) return;
              doneWasCalled = true;
              setToolJSX({
                jsx: null,
                shouldHidePromptInput: false,
                clearLocalJSX: true,
              });
              void resolve({ messages: [], shouldQuery: false, command });
            });
        });
      }
      case 'local': {
        const displayArgs = command.isSensitive && argsForDispatch.trim() ? '***' : argsForDispatch;
        const userMessage = createUserMessage({
          content: prepareUserContent({
            inputString: formatCommandInput(command, displayArgs),
            precedingInputBlocks,
          }),
        });

        try {
          const syntheticCaveatMessage = createSyntheticUserCaveatMessage();
          const mod = await command.load();
          const result = await mod.call(argsForDispatch, {
            ...context,
            submissionOrigin,
          });

          if (result.type === 'skip') {
            return {
              messages: [],
              shouldQuery: false,
              command,
            };
          }

          // Use discriminated union to handle different result types
          if (result.type === 'compact') {
            // Append slash command messages to messagesToKeep so that
            // attachments and hookResults come after user messages
            const slashCommandMessages = [
              syntheticCaveatMessage,
              userMessage,
              ...(result.displayText
                ? [
                    createUserMessage({
                      content: `<local-command-stdout>${result.displayText}</local-command-stdout>`,
                      // --resume looks at latest timestamp message to determine which message to resume from
                      // This is a perf optimization to avoid having to recaculcate the leaf node every time
                      // Since we're creating a bunch of synthetic messages for compact, it's important to set
                      // the timestamp of the last message to be slightly after the current time
                      // This is mostly important for sdk / -p mode
                      timestamp: new Date(Date.now() + 100).toISOString(),
                    }),
                  ]
                : []),
            ];
            const compactionResultWithSlashMessages = {
              ...result.compactionResult,
              messagesToKeep: [...(result.compactionResult.messagesToKeep ?? []), ...slashCommandMessages],
            };
            // Reset microcompact state since full compact replaces all
            // messages — old tool IDs are no longer relevant. Budget state
            // (on toolUseContext) needs no reset: stale entries are inert
            // (UUIDs never repeat, so they're never looked up).
            resetMicrocompactState();
            return {
              messages: buildPostCompactMessages(compactionResultWithSlashMessages) as AssistantMessage[],
              shouldQuery: false,
              command,
            };
          }

          // densable headless local → model turn (e.g. ultrareview non-interactive)
          if (result.type === 'query') {
            const stdout = result.value;
            const promptText = result.prompt?.trim() ? result.prompt : undefined;
            return {
              messages: [
                userMessage,
                createCommandInputMessage(`<local-command-stdout>${stdout}</local-command-stdout>`, {
                  commandRun: slashCommandRun(command, argsForDispatch),
                }),
                ...(promptText
                  ? [
                      createUserMessage({
                        content: promptText,
                        isMeta: true,
                      }),
                    ]
                  : []),
              ],
              shouldQuery: true,
              command,
              resultText: stdout,
            };
          }

          // Text result — use system message so it doesn't render as a user bubble.
          // Official 2.1.328 (#677): honor isDisplayOnly + metaMessages (e.g. /list-agents).
          const outputTag = result.level === 'error' ? 'local-command-stderr' : 'local-command-stdout';
          const textResultExtras = result as {
            isDisplayOnly?: boolean;
            metaMessages?: string[];
          };
          const isDisplayOnly = textResultExtras.isDisplayOnly === true;
          const rawMetaMessages = Array.isArray(textResultExtras.metaMessages) ? textResultExtras.metaMessages : [];
          const metaMessages = rawMetaMessages.map((content: string) => createUserMessage({ content, isMeta: true }));
          const inputMessage = isDisplayOnly
            ? createCommandInputMessage(formatCommandInput(command, displayArgs), {
                commandRun: slashCommandRun(command, argsForDispatch),
                isDisplayOnly: true,
              })
            : userMessage;
          return {
            messages: [
              inputMessage,
              createCommandInputMessage(`<${outputTag}>${result.value}</${outputTag}>`, {
                commandRun: slashCommandRun(command, argsForDispatch),
                ...(isDisplayOnly && { isDisplayOnly: true }),
              }),
              ...metaMessages,
            ],
            shouldQuery: false,
            command,
            resultText: result.value,
            ...(rawMetaMessages.length > 0 && { metaTexts: rawMetaMessages }),
          };
        } catch (e) {
          logError(e);
          return {
            messages: [
              userMessage,
              createCommandInputMessage(`<local-command-stderr>${errorMessage(e)}</local-command-stderr>`, {
                commandRun: slashCommandRun(command, argsForDispatch),
              }),
            ],
            shouldQuery: false,
            command,
          };
        }
      }
      case 'prompt': {
        try {
          // densable kt @208163281 — peel nested `/skill` tokens off first-command args.
          const originalRemainder = argsForDispatch;
          const stackedParse = shouldParseStackedSlash(command)
            ? parseStackedSlashCommands(
                originalRemainder,
                originalRemainder,
                context.options.commands,
                _isAlreadyProcessing ? () => true : undefined,
              )
            : {
                stacked: [] as ReturnType<typeof parseStackedSlashCommands>['stacked'],
                trailingArgs: originalRemainder,
                capped: false,
              };
          const stackedCommands = stackedParse.stacked;
          const trailingArgs = stackedParse.trailingArgs;
          if (stackedCommands.length > 0) {
            logEvent('tengu_stacked_slash_commands', {
              stacked_count: stackedCommands.length,
            });
          }
          // Official 2.1.325 (#731): UserPromptSubmit / prompt.submit BEFORE
          // UserPromptExpansion and skill/slash expansion (`!h && await Me?.() === !1`).
          const isForked =
            resolveSkillExecutionContext(command, trailingArgs, context) === 'fork' &&
            !isCoordinatorMainThread(context.agentId);
          if (!isForked && (await checkLine?.()) === false) {
            logCmdDispatch(
              context.abortController?.signal.aborted ? 'cmd_prompt_aborted' : 'cmd_prompt_submit_hook_blocked',
            );
            return {
              messages: [
                createUserMessage({
                  content: prepareUserContent({
                    inputString: formatCommandInput(command, argsForDispatch),
                    precedingInputBlocks,
                  }),
                  uuid,
                }),
              ],
              shouldQuery: true,
              command,
            };
          }
          // densable Ze @208164542 — UserPromptExpansion before effort / fork / Le.
          const expansionContext = withSafeSessionHooksContext(context);
          const expansion = await runUserPromptExpansionHook(command, trailingArgs, expansionContext);
          if ('blocked' in expansion) {
            logCmdHookBlocked(command.name);
            return { ...expansion.blocked, command };
          }
          // densable user-slash: onUserTypedArgs then getDefaultEffort notice
          // only when getEffort is undefined. Fork splices notice at [1];
          // Le pushes it after the load result. No N9 here (289 dropped 247).
          let effortNotice: ReturnType<typeof createSystemMessage> | undefined;
          if (!context.options.isNonInteractiveSession) {
            command.onUserTypedArgs?.(trailingArgs, context);
            if (command.getEffort?.(trailingArgs, context) === undefined) {
              const notice = command.getDefaultEffort?.(trailingArgs, context)?.notice;
              if (notice) {
                effortNotice = createSystemMessage(notice, 'notice');
              }
            }
          }
          // Official 2.1.325 (#731): forked slash commands run
          // executeUserPromptSubmitHooks BEFORE executeForkedSlashCommand.
          if (isForked) {
            const rawSlashText = `/${resolvedName} ${argsForDispatch}`.trim();
            const precedingText = precedingInputBlocks
              .filter((b): b is TextBlockParam => b.type === 'text')
              .map(b => b.text)
              .join('\n');
            const hookPrompt = precedingText ? `${precedingText}\n${rawSlashText}` : rawSlashText;
            const additionalContextAttachments: AttachmentMessage[] = [];
            const hookErrors: string[] = [];
            const mode = expansionContext.getAppState().toolPermissionContext?.mode ?? 'default';
            for await (const hookResult of executeUserPromptSubmitHooks(
              hookPrompt,
              mode,
              expansionContext,
              undefined,
              precedingInputBlocks.length > 0 ? { promptContentBlocks: precedingInputBlocks } : undefined,
            )) {
              if (hookResult.message?.type === 'progress') continue;
              if (hookResult.message?.type === 'attachment') {
                const att = hookResult.message.attachment;
                if (att && 'hookEvent' in att && att.hookEvent === 'UserPromptSubmit') {
                  if (att.type === 'hook_non_blocking_error') {
                    const stderr = 'stderr' in att && typeof att.stderr === 'string' ? att.stderr : '';
                    const exitCode = 'exitCode' in att ? String(att.exitCode) : '';
                    hookErrors.push(stderr || `Exit code ${exitCode}`);
                  } else if (att.type === 'hook_error_during_execution') {
                    const content = 'content' in att && typeof att.content === 'string' ? att.content : '';
                    if (content) hookErrors.push(content);
                  }
                }
              }
              if (hookResult.blockingError) {
                logCmdDispatch('cmd_prompt_submit_hook_blocked');
                const blockingMessage = getUserPromptSubmitHookBlockingMessage(hookResult.blockingError);
                const msg =
                  hookResult.suppressOriginalPrompt === true
                    ? blockingMessage
                    : `${blockingMessage}\n\nOriginal prompt: ${hookPrompt}`;
                return {
                  messages: [createSystemMessage(msg, 'warning', undefined, true)],
                  shouldQuery: false,
                  resultText: msg,
                  command,
                  forkDispatched: true,
                };
              }
              if (hookResult.preventContinuation) {
                logCmdDispatch('cmd_prompt_submit_hook_stopped');
                const stopMsg = hookResult.stopReason
                  ? `Operation stopped by hook: ${hookResult.stopReason}`
                  : 'Operation stopped by hook';
                return {
                  messages: [
                    createUserMessage({ content: stopMsg }),
                    createSystemMessage(stopMsg, 'warning', undefined, true),
                  ],
                  shouldQuery: false,
                  resultText: stopMsg,
                  command,
                  forkDispatched: true,
                };
              }
              if (hookResult.additionalContexts && hookResult.additionalContexts.length > 0) {
                additionalContextAttachments.push(
                  createAttachmentMessage({
                    type: 'hook_additional_context',
                    content: hookResult.additionalContexts,
                    hookName: 'UserPromptSubmit',
                    toolUseID: `hook-${randomUUID()}`,
                    hookEvent: 'UserPromptSubmit',
                  }),
                );
              }
            }
            // Official 2.1.325 (#676): abort race check before forked skill expansion / embedded shell lines.
            if (context.abortController?.signal.aborted) {
              logCmdDispatch('cmd_prompt_aborted');
              return {
                messages: [createUserInterruptionMessage({ toolUse: false })],
                shouldQuery: false,
                command,
                forkDispatched: true,
              };
            }
            const forked = await executeForkedSlashCommand(
              command,
              trailingArgs,
              context,
              precedingInputBlocks,
              setToolJSX,
              canUseTool ?? hasPermissionsToUseTool,
              autonomy,
            );
            if (hookErrors.length > 0) {
              forked.messages.push(
                createSystemMessage(`UserPromptSubmit hook error: ${hookErrors.join('; ')}`, 'warning'),
              );
            }
            const injected = [...expansion.hookMessages, ...additionalContextAttachments];
            if (injected.length > 0) {
              forked.messages.splice(1, 0, ...injected);
            }
            if (effortNotice) {
              forked.messages.splice(1, 0, effortNotice);
            }
            forked.forkDispatched = true;
            if (context.abortController?.signal.aborted) {
              forked.ownPassCutShort = true;
            }
            return forked;
          }

          // Official 2.1.325 (#676): abort race check before getPromptForCommand / embedded shell lines.
          if (context.abortController?.signal.aborted) {
            throw new AbortError();
          }

          const loaded = await getMessagesForPromptSlashCommand(
            command,
            trailingArgs,
            context,
            precedingInputBlocks,
            imageContentBlocks,
            uuid,
            expansion.hookMessages,
            modelScheduledOrigin,
            false,
            ideSelection,
          );
          if (stackedCommands.length > 0) {
            const head = loaded.messages[0];
            if (head?.type === 'user' && !head.isMeta) {
              (head as { stackedOriginalInput?: string }).stackedOriginalInput =
                `/${command.name} ${originalRemainder}`;
            }
          }
          for (const stackedCommand of stackedCommands) {
            try {
              // densable Ze on each stacked skill; blocked → warning + continue.
              const stackedExpansion = await runUserPromptExpansionHook(stackedCommand, trailingArgs, expansionContext);
              if ('blocked' in stackedExpansion) {
                loaded.messages.push(
                  createSystemMessage(
                    `Stacked skill /${getCommandName(stackedCommand)} blocked by UserPromptExpansion hook`,
                    'warning',
                  ),
                );
                continue;
              }
              if (!context.options.isNonInteractiveSession) {
                stackedCommand.onUserTypedArgs?.(trailingArgs, context);
                if (stackedCommand.getEffort?.(trailingArgs, context) === undefined) {
                  const stackedNotice = stackedCommand.getDefaultEffort?.(trailingArgs, context)?.notice;
                  if (stackedNotice) {
                    loaded.messages.push(createSystemMessage(stackedNotice, 'notice'));
                  }
                }
              }
              if (stackedCommand.type === 'prompt' && stackedCommand.userInvocable !== false) {
                recordSkillUsage(stackedCommand.name);
                const stackedMarketplace = stackedCommand.pluginInfo
                  ? parsePluginIdentifier(stackedCommand.pluginInfo.repository).marketplace
                  : undefined;
                void logSkillActivatedOTelEvent({
                  skillName: stackedCommand.name,
                  pluginName: stackedCommand.pluginInfo?.pluginManifest.name,
                  isOfficial:
                    stackedCommand.source === 'bundled' ||
                    (stackedMarketplace !== undefined && isOfficialMarketplaceName(stackedMarketplace)),
                  source: stackedCommand.source,
                  trigger: 'user-slash',
                });
              }
              if (stackedCommand.pluginInfo) {
                incrementPluginUsage(stackedCommand.pluginInfo.repository);
              }
              if (!(stackedCommand.isMcp && stackedCommand.loadedFrom !== 'mcp')) {
                logEvent('tengu_input_command', {
                  input: stackedCommand.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                  invocation_trigger: 'user-slash' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                });
              }
              if (context.abortController?.signal.aborted) {
                throw new AbortError();
              }
              const next = await getMessagesForPromptSlashCommand(
                stackedCommand,
                trailingArgs,
                context,
                [],
                [],
                undefined,
                stackedExpansion.hookMessages,
                modelScheduledOrigin,
                false,
                undefined,
                true,
              );
              const stackedHead = next.messages[0];
              if (stackedHead?.type === 'user' && !stackedHead.isMeta) {
                (stackedHead as { stackedExpansion?: boolean }).stackedExpansion = true;
              }
              loaded.messages.push(...next.messages);
              loaded.allowedTools = [...(loaded.allowedTools ?? []), ...(next.allowedTools ?? [])];
              loaded.disallowedTools = [...(loaded.disallowedTools ?? []), ...(next.disallowedTools ?? [])];
              loaded.model = next.model ?? loaded.model;
              loaded.effort = next.effort ?? loaded.effort;
            } catch (stackedError) {
              if (stackedError instanceof MalformedCommandError || isAbortError(stackedError)) throw stackedError;
              logError(stackedError);
              logForDebugging('stacked slash command expansion threw');
              loaded.messages.push(
                createSystemMessage(
                  `Stacked skill /${getCommandName(stackedCommand)} failed to load: ${errorMessage(stackedError)}`,
                  'warning',
                ),
              );
            }
          }
          if (stackedParse.capped) {
            loaded.messages.push(
              createSystemMessage(
                `Stacked command limit (${STACKED_SLASH_LIMIT}) reached — remaining input passed as arguments`,
                'warning',
              ),
            );
          }
          if (effortNotice) {
            loaded.messages.push(effortNotice);
          }
          return loaded;
        } catch (e) {
          // Handle abort errors specially to show proper "Interrupted" message (SEA `Ue(h)` = isAbortError)
          if (isAbortError(e)) {
            return {
              messages: [
                createUserMessage({
                  content: prepareUserContent({
                    inputString: formatCommandInput(command, argsForDispatch),
                    precedingInputBlocks,
                  }),
                }),
                createUserInterruptionMessage({ toolUse: false }),
              ],
              shouldQuery: false,
              command,
            };
          }
          return {
            messages: [
              createUserMessage({
                content: prepareUserContent({
                  inputString: formatCommandInput(command, argsForDispatch),
                  precedingInputBlocks,
                }),
              }),
              createUserMessage({
                content: `<local-command-stderr>${errorMessage(e)}</local-command-stderr>`,
              }),
            ],
            shouldQuery: false,
            command,
          };
        }
      }
    }
  } catch (e) {
    if (e instanceof MalformedCommandError) {
      // Official 2.1.346 (#652): tag MalformedCommandError with
      // `<local-command-stderr>` so `claude -p` text/JSON exits with status 1
      // when a skill or custom command fails to build its prompt (e.g. its
      // embedded shell command fails).
      return {
        messages: [
          createUserMessage({
            content: prepareUserContent({
              inputString: `<local-command-stderr>${e.message}</local-command-stderr>`,
              precedingInputBlocks,
            }),
          }),
        ],
        shouldQuery: false,
        command,
      };
    }
    throw e;
  }
}

function formatCommandInput(command: CommandBase, args: string): string {
  return formatCommandInputTags(getCommandName(command), args);
}

/**
 * Formats the metadata for a skill loading message.
 * Used by the Skill tool and for subagent skill preloading.
 */
export function formatSkillLoadingMetadata(skillName: string, _progressMessage: string = 'loading'): string {
  // Use skill name only - UserCommandMessage renders as "Skill(name)"
  return [
    `<${COMMAND_MESSAGE_TAG}>${skillName}</${COMMAND_MESSAGE_TAG}>`,
    `<${COMMAND_NAME_TAG}>${skillName}</${COMMAND_NAME_TAG}>`,
    `<skill-format>true</skill-format>`,
  ].join('\n');
}

/**
 * Formats the metadata for a slash command loading message.
 */
function formatSlashCommandLoadingMetadata(commandName: string, args?: string): string {
  return [
    `<${COMMAND_MESSAGE_TAG}>${commandName}</${COMMAND_MESSAGE_TAG}>`,
    `<${COMMAND_NAME_TAG}>/${commandName}</${COMMAND_NAME_TAG}>`,
    args ? `<command-args>${args}</command-args>` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Formats the loading metadata for a command (skill or slash command).
 * User-invocable skills use slash command format (/name), while model-only
 * skills use the skill format ("The X skill is running").
 */
function formatCommandLoadingMetadata(command: CommandBase & PromptCommand, args?: string): string {
  // Use command.name (the qualified name including plugin prefix, e.g.
  // "product-management:feature-spec") instead of userFacingName() which may
  // strip the plugin prefix via displayName fallback.
  // User-invocable skills should show as /command-name like regular slash commands
  if (command.userInvocable !== false) {
    return formatSlashCommandLoadingMetadata(command.name, args);
  }
  // Model-only skills (userInvocable: false) show as "The X skill is running"
  if (command.loadedFrom === 'skills' || command.loadedFrom === 'plugin' || command.loadedFrom === 'mcp') {
    return formatSkillLoadingMetadata(command.name, command.progressMessage);
  }
  return formatSlashCommandLoadingMetadata(command.name, args);
}

export async function processPromptSlashCommand(
  commandName: string,
  args: string,
  commands: Command[],
  context: ToolUseContext,
  imageContentBlocks: ContentBlockParam[] = [],
  /** densable `I` / `readOnlySkillLoad` — Skill tool passes `IQ(context)`. */
  readOnlySkillLoad = false,
): Promise<SlashCommandResult> {
  const command = findCommand(commandName, commands);
  if (!command) {
    throw new MalformedCommandError(`Unknown command: ${commandName}`);
  }
  if (command.type !== 'prompt') {
    throw new Error(
      `Unexpected ${command.type} command. Expected 'prompt' command. Use /${commandName} directly in the main conversation.`,
    );
  }
  return getMessagesForPromptSlashCommand(
    command,
    args,
    { ...context, skillInvokedBy: 'claude' },
    [],
    imageContentBlocks,
    undefined,
    [],
    undefined,
    readOnlySkillLoad,
    undefined,
    true,
  );
}

async function getMessagesForPromptSlashCommand(
  command: CommandBase & PromptCommand,
  args: string,
  context: ToolUseContext,
  precedingInputBlocks: ContentBlockParam[] = [],
  imageContentBlocks: ContentBlockParam[] = [],
  uuid?: string,
  /** densable Le `g` — UserPromptExpansion hookMessages. */
  hookMessages: SlashCommandResult['messages'] = [],
  /** densable: stamp options.modelScheduledOrigin for getPromptForCommand. */
  modelScheduledOrigin?: boolean,
  /** densable `I` — Skill tool passes `IQ(context)`. */
  readOnlySkillLoad = false,
  /** Official 2.1.328 (`chunk@319394973.js:48800`): non-diff IDE selection. */
  ideSelection?: IDESelection,
  /** Official 2.1.334 (#478): restrict mid-turn Skill / stacked prompt attachments to @-mentions + nested memory. */
  inputMentionsOnly = false,
): Promise<SlashCommandResult> {
  // densable `Le`: `IQ(o)&&!I` — user slash on coordinator main summarizes;
  // Skill tool passes I so this gate is false and the body loads read-only.
  if (isCoordinatorMainThread(context.agentId) && !readOnlySkillLoad) {
    const metadata = formatCommandLoadingMetadata(command, args);
    const mcpPrompt = command.isMcp === true && command.loadedFrom !== 'mcp';
    const overrideBlocked = isSkillModelInvocationBlockedByOverride(
      resolveSkillOverrideMode(command, {
        skillOverrides: getInitialSettings().skillOverrides,
        settingsDisableBundledSkills: getInitialSettings().disableBundledSkills,
      }),
    );
    if (command.disableModelInvocation || mcpPrompt || overrideBlocked) {
      const parts: string[] = [
        mcpPrompt
          ? `"/${command.name}" is an MCP prompt and cannot run in coordinator mode: the coordinator does not load prompt content, and workers cannot invoke MCP prompts via the ${SKILL_TOOL_NAME} tool.`
          : `Skill "/${command.name}" is user-invocable only (${command.disableModelInvocation ? 'disable-model-invocation' : 'disabled for model invocation in settings'}) and cannot run in coordinator mode: the coordinator does not load skill content, and workers cannot invoke it via the ${SKILL_TOOL_NAME} tool.`,
      ];
      if (command.description) {
        parts.push(`Description: ${command.description}`);
      }
      const liveSubcommands = Object.entries(command.subcommands ?? {})
        .filter(([, target]) => {
          const resolved = findCommand(target, context.options.commands ?? []);
          if (!resolved || !isCommandEnabled(resolved)) return false;
          if (resolved.disableModelInvocation) return false;
          if (
            isSkillModelInvocationBlockedByOverride(
              resolveSkillOverrideMode(resolved, {
                skillOverrides: getInitialSettings().skillOverrides,
                settingsDisableBundledSkills: getInitialSettings().disableBundledSkills,
              }),
            )
          ) {
            return false;
          }
          return !(resolved.isMcp && resolved.loadedFrom !== 'mcp');
        })
        .map(([name]) => name);
      if (liveSubcommands.length > 0) {
        parts.push(
          `Note: the subcommands ${liveSubcommands.map(name => `"/${command.name} ${name}"`).join(', ')} route to their own dedicated commands and DO still work when the user types them directly in the terminal (remote-control clients gate some commands separately).`,
        );
      }
      parts.push(
        `\nDo not instruct workers to invoke this via the ${SKILL_TOOL_NAME} tool — it will be refused. Tell the user that ${liveSubcommands.length > 0 ? `/${command.name} itself (beyond the subcommands above) is` : `the /${command.name} command is`} unavailable in coordinator mode. If — and only if — the underlying task is achievable with the tools workers actually hold, you may brief a worker to do that work directly; do not promise this otherwise.`,
      );
      return {
        messages: [
          createUserMessage({ content: metadata, uuid }),
          createUserMessage({
            content: [{ type: 'text', text: parts.join('\n') }],
            isMeta: true,
          }),
          ...hookMessages,
        ],
        shouldQuery: true,
        disallowedTools: parseToolListFromCLI(command.disallowedTools ?? []),
        command,
      };
    }
    const parts: string[] = [`Skill "/${command.name}" is available for workers.`];
    if (command.description) {
      parts.push(`Description: ${command.description}`);
    }
    if (command.whenToUse) {
      parts.push(`When to use: ${command.whenToUse}`);
    }
    const skillAllowedTools = await resolveTrustedSkillAllowedTools(command);
    if (skillAllowedTools.length > 0) {
      parts.push(`This skill grants workers additional tool permissions: ${skillAllowedTools.join(', ')}`);
    }
    parts.push(
      `\nInstruct a worker to use this skill by including "Use the /${command.name} skill" in your Agent prompt. The worker has access to the Skill tool and will receive the skill's content and permissions when it invokes it.`,
    );
    return {
      messages: [
        createUserMessage({ content: metadata, uuid }),
        createUserMessage({
          content: [{ type: 'text', text: parts.join('\n') }],
          isMeta: true,
        }),
        ...hookMessages,
      ],
      shouldQuery: true,
      disallowedTools: parseToolListFromCLI(command.disallowedTools ?? []),
      command,
    };
  }

  const promptShellHandOff: Array<{ tool: string; command: string }> = [];
  const result = await getSkillPromptBlocks(command, args, {
    ...context,
    promptShellHandOff,
    renderedCommand: { name: command.name, source: command.source },
    ...((modelScheduledOrigin || readOnlySkillLoad) && {
      options: {
        ...context.options,
        ...(modelScheduledOrigin ? { modelScheduledOrigin: true as const } : {}),
        ...(readOnlySkillLoad ? { isSkillPreload: true, readOnlySkillLoad: true } : {}),
      },
    }),
  });

  // Register skill hooks if defined. Under ["hooks"]-only (skills not locked),
  // user skills still load and reach this point — block hook REGISTRATION here
  // where source is known. Mirrors the agent frontmatter gate in runAgent.ts.
  // densable: `(!Id("hooks")||V2(source))&&!I`
  const hooksAllowedForThisSkill =
    (!isRestrictedToPluginOnly('hooks') || isSourceAdminTrusted(command.source)) && !readOnlySkillLoad;
  // #1018 (official ce / P): if a skill declares hooks and they are blocked
  // (e.g. under allowManagedHooksOnly) or rejected by bounds, revoke allowed-tools.
  const hooksBlockedForThisSkill = command.hooks !== undefined && !hooksAllowedForThisSkill;
  const hooksBoundsFailure =
    command.hooks && hooksAllowedForThisSkill
      ? registerSkillHooks(
          context.setAppState,
          getSessionId(),
          command.hooks,
          command.name,
          command.type === 'prompt' ? command.skillRoot : undefined,
        )
      : undefined;

  // Record skill invocation for compaction preservation, scoped by agent context.
  // Skills are tagged with their agentId so only skills belonging to the current
  // agent are restored during compaction (preventing cross-agent leaks).
  const skillPath = command.source ? `${command.source}:${command.name}` : command.name;
  const skillContent = result
    .filter((b): b is TextBlockParam => b.type === 'text')
    .map(b => b.text)
    .join('\n\n');
  addInvokedSkill(command.name, skillPath, skillContent, getAgentContext()?.agentId ?? null);

  if (context.options) {
    context.options.activeSkill = command.unqualifiedName ?? command.name;
  }

  const metadata = formatCommandLoadingMetadata(command, args);

  const additionalAllowedTools =
    readOnlySkillLoad || hooksBlockedForThisSkill || hooksBoundsFailure !== undefined
      ? []
      : parseToolListFromCLI(await resolveTrustedSkillAllowedTools(command));
  // densable 2.1.229 — command.disallowedTools → alwaysDenyRules.command
  // Official 2.1.336 #167 (`chunk-k4y9mnay.js`): preserve `Agent(web-fetch)`
  // when a forked subagent lacks direct `WebFetch` and relies on `web-fetch` agent.
  const additionalDisallowedTools = filterSkillDisallowedToolsForSubagent(
    parseToolListFromCLI(command.type === 'prompt' ? (command.disallowedTools ?? []) : []),
    context,
  );
  if (additionalDisallowedTools.length > 0) {
    context.setToolPermissionContext(prev => {
      const current = prev.alwaysDenyRules.command ?? [];
      const next = [...new Set([...current, ...additionalDisallowedTools])];
      if (next.length === current.length && next.every((value, index) => value === current[index])) {
        return prev;
      }
      return {
        ...prev,
        alwaysDenyRules: {
          ...prev.alwaysDenyRules,
          command: next,
        },
      };
    });
  }

  // Create content for the main message, including any pasted images
  const mainMessageContent: ContentBlockParam[] =
    imageContentBlocks.length > 0 || precedingInputBlocks.length > 0
      ? [...imageContentBlocks, ...precedingInputBlocks, ...result]
      : result;

  // Extract attachments from command arguments (@-mentions, MCP resources,
  // agent mentions in SKILL.md). skipSkillDiscovery prevents the SKILL.md
  // content itself from triggering discovery — it's meta-content, not user
  // intent, and a large SKILL.md (e.g. 110KB) would fire chunked AKI queries
  // adding seconds of latency to every skill invocation.
  // densable 2.1.228 #12 xTt: hardened synced/MCP skill bodies must not expand @.
  // densable: skip attachments when I || modelScheduledOrigin (I||C) OR Lje(e).
  let attachmentMessages: AttachmentMessage[] = [];
  if (!readOnlySkillLoad && !modelScheduledOrigin && !shouldSkipSkillAttachments(command)) {
    let skipAtMentions = command.loadedFrom === 'mcp';
    if (command.loadedFrom === 'syncedSkills' || command.loadedFrom === 'mcp') {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const harden =
          require('../../skills/syncedSkillsHarden.js') as typeof import('../../skills/syncedSkillsHarden.js');
        skipAtMentions = harden.shouldHardenSkillBody(command.loadedFrom);
      } catch {
        skipAtMentions = true;
      }
    }
    const effectiveIdeSelection = ideSelection?.source === 'diff' ? null : (ideSelection ?? null);
    attachmentMessages = await toArray(
      getAttachmentMessages(
        result
          .filter((block): block is TextBlockParam => block.type === 'text')
          .map(block => block.text)
          .join(' '),
        context,
        effectiveIdeSelection,
        [], // queuedCommands - handled by query.ts for mid-turn attachments
        context.messages,
        'repl_main_thread',
        {
          skipSkillDiscovery: true,
          skipAtMentions,
          planSlugSeed: args,
          // Official 2.1.334 (#478): avoid re-emitting turn-level agent list
          // and MCP server instructions for each Skill call in the same reply,
          // while preserving IDE selection & planSlugSeed on user slash turns.
          ...(inputMentionsOnly ? { inputMentionsOnly: true } : {}),
        } as GetAttachmentsOptions,
      ),
    );
  }

  const markTurnCompanion = <T extends Message>(msg: T): T =>
    msg.type === 'user' ? ({ ...msg, turnCompanion: true } as T) : msg;

  const messages = [
    createUserMessage({
      content: metadata,
      uuid,
    }),
    ...[
      createUserMessage({
        content: mainMessageContent,
        isMeta: true,
        ...(promptShellHandOff.length > 0 && {
          promptShellHandOff: {
            agentId: context.agentId ?? null,
            commands: promptShellHandOff,
          },
        }),
      }),
      ...attachmentMessages,
      ...hookMessages,
    ].map(markTurnCompanion),
    createAttachmentMessage({
      type: 'command_permissions',
      allowedTools: additionalAllowedTools,
      model: command.model,
    }),
  ];

  return {
    messages,
    shouldQuery: true,
    allowedTools: additionalAllowedTools,
    disallowedTools: additionalDisallowedTools,
    model: command.model,
    effort: resolveSkillEffort(command, args, context),
    command,
  };
}

import type { ContentBlock, ToolResultBlockParam, ToolUseBlockParam } from '@anthropic-ai/sdk/resources/index.mjs';
type BetaContentBlock = ContentBlock | ToolResultBlockParam;
import * as React from 'react';
import { ConfigurableShortcutHint } from 'src/components/ConfigurableShortcutHint.js';
import { CtrlOToExpand, SubAgentProvider } from 'src/components/CtrlOToExpand.js';
import { Byline, KeyboardShortcutHint } from '@anthropic/ink';
import { AgentProgressLine } from 'src/components/AgentProgressLine.js';
import { FallbackToolUseErrorMessage } from 'src/components/FallbackToolUseErrorMessage.js';
import { FallbackToolUseRejectedMessage } from 'src/components/FallbackToolUseRejectedMessage.js';
import { Markdown } from 'src/components/Markdown.js';
import { Message as MessageComponent } from 'src/components/Message.js';
import { MessageResponse } from 'src/components/MessageResponse.js';
import { ToolUseLoader } from 'src/components/ToolUseLoader.js';
import { Box, Text } from '@anthropic/ink';
import { findToolByName, type Tools } from 'src/Tool.js';
import type { Message, ProgressMessage } from 'src/types/message.js';
import type { AgentToolProgress } from 'src/types/tools.js';
import { count } from 'src/utils/array.js';
import { getSearchOrReadFromContent, getSearchReadSummaryText } from 'src/utils/collapseReadSearch.js';
import { formatDuration, formatFileSize, formatNumber } from 'src/utils/format.js';
import { buildSubagentLookups, createAssistantMessage, EMPTY_LOOKUPS } from 'src/utils/messages.js';
import type { ModelAlias } from 'src/utils/model/aliases.js';
import { getMainLoopModel, parseUserSpecifiedModel, renderModelName } from 'src/utils/model/model.js';
import { isScreenReaderModeEnabled } from 'src/utils/screenReaderGate.js';
import { getBootstrapSession, RootSessionSlot } from 'src/utils/sessionHost.js';
import type { Theme, ThemeName } from 'src/utils/theme.js';
import { getAgentColor } from './agentColorManager.js';
import { GENERAL_PURPOSE_AGENT } from './built-in/generalPurposeAgent.js';
import { isWebFetchAgentTypeName, splitWebFetchAgentReport, WEB_FETCH_AGENT_TYPE } from './built-in/webFetchAgent.js';
import { AGENT_TOOL_NAME } from './constants.js';
import type { AgentToolOutput, Progress, RemoteLaunchedOutput } from './uiTypes.js';
import { BetaUsage } from '@anthropic-ai/sdk/resources/beta.mjs';

const MAX_PROGRESS_MESSAGES_TO_SHOW = 3;

/**
 * Guard: checks if progress data has a `message` field (agent_progress or
 * skill_progress).  Other progress types (e.g. bash_progress forwarded from
 * sub-agents) lack this field and must be skipped by UI helpers.
 */
function hasProgressMessage(data: Progress): data is AgentToolProgress {
  if (!('message' in data)) {
    return false;
  }
  const msg = (data as AgentToolProgress).message;
  return msg != null && typeof msg === 'object' && 'type' in msg;
}

function isToolUseOrResultMessage(progressMessage: ProgressMessage<AgentToolProgress>): boolean {
  const firstBlock = progressMessage.data.message.message.content[0];
  return firstBlock?.type === 'tool_use' || firstBlock?.type === 'tool_result';
}

function isWebFetchSubagentProgress(progressMessages: ProgressMessage<Progress>[], fallback = false): boolean {
  const entry = progressMessages.find(
    m =>
      (m.data as { type?: string } | undefined)?.type === 'agent_progress' &&
      (m.data as { agentType?: string } | undefined)?.agentType !== undefined,
  );
  if (!entry) {
    return fallback;
  }
  const data = entry.data as { isBuiltIn?: boolean; agentType?: string };
  return data.isBuiltIn === undefined
    ? isWebFetchAgentTypeName(data.agentType)
    : data.isBuiltIn && data.agentType === WEB_FETCH_AGENT_TYPE;
}

function CollapsedListSummary({
  count: itemCount,
  unit = 'line',
  expandable = false,
}: {
  count: number;
  unit?: string;
  expandable?: boolean;
}): React.ReactNode {
  if (itemCount <= 0) {
    return null;
  }
  const label = `… +${itemCount} ${itemCount === 1 ? unit : `${unit}s`}`;
  return (
    <Text dimColor>
      {label}
      {expandable && (
        <>
          {' '}
          <CtrlOToExpand />
        </>
      )}
    </Text>
  );
}

/**
 * Check if a progress message is a search/read/REPL operation (tool use or result).
 * Returns { isSearch, isRead, isREPL } if it's a collapsible operation, null otherwise.
 *
 * For tool_result messages, uses the provided `toolUseByID` map to find the
 * corresponding tool_use block instead of relying on `normalizedMessages`.
 */
function getSearchOrReadInfo(
  progressMessage: ProgressMessage<Progress>,
  tools: Tools,
  toolUseByID: Map<string, ToolUseBlockParam>,
): { isSearch: boolean; isRead: boolean; isREPL: boolean } | null {
  if (!hasProgressMessage(progressMessage.data)) {
    return null;
  }
  const message = progressMessage.data.message;

  // Check tool_use (assistant message)
  if (message.type === 'assistant') {
    return getSearchOrReadFromContent(message.message.content[0], tools);
  }

  // Check tool_result (user message) - find corresponding tool use from the map
  if (message.type === 'user') {
    const content = message.message.content[0];
    if (content?.type === 'tool_result') {
      const toolUse = toolUseByID.get(content.tool_use_id);
      if (toolUse) {
        return getSearchOrReadFromContent(toolUse, tools);
      }
    }
  }

  return null;
}

type SummaryMessage = {
  type: 'summary';
  searchCount: number;
  readCount: number;
  replCount: number;
  uuid: string;
  isActive: boolean; // true if still in progress (last message was tool_use, not tool_result)
};

type ProcessedMessage = { type: 'original'; message: ProgressMessage<AgentToolProgress> } | SummaryMessage;

type OpenProgressGroup = {
  searchCount: number;
  readCount: number;
  replCount: number;
  startUuid: string;
};

export type ProgressTrailState = {
  processedSourceCount: number;
  lastSourceUuid: string | undefined;
  tools: Tools | null;
  toolUseByID: Map<string, ToolUseBlockParam>;
  stable: ProcessedMessage[];
  stableCountableCount: number;
  openGroup: OpenProgressGroup | null;
};

export function createProgressTrailState(): ProgressTrailState {
  return {
    processedSourceCount: 0,
    lastSourceUuid: undefined,
    tools: null,
    toolUseByID: new Map(),
    stable: [],
    stableCountableCount: 0,
    openGroup: null,
  };
}

function isCountableProcessedMessage(m: ProcessedMessage): boolean {
  if (m.type === 'summary') {
    return m.searchCount + m.readCount + m.replCount > 0;
  }
  const data = m.message.data;
  if (!hasProgressMessage(data)) {
    return false;
  }
  return data.message.message.content.some((content: BetaContentBlock) => content.type === 'tool_use');
}

function hasOpenGroupCounts(group: OpenProgressGroup): boolean {
  return group.searchCount > 0 || group.readCount > 0 || group.replCount > 0;
}

function toSummaryMessage(group: OpenProgressGroup, isActive: boolean): SummaryMessage {
  return {
    type: 'summary',
    searchCount: group.searchCount,
    readCount: group.readCount,
    replCount: group.replCount,
    uuid: `summary-${group.startUuid}`,
    isActive,
  };
}

function pushStableMessage(state: ProgressTrailState, msg: ProcessedMessage): void {
  state.stable.push(msg);
  if (isCountableProcessedMessage(msg)) {
    state.stableCountableCount++;
  }
}

function flushOpenGroup(state: ProgressTrailState): void {
  if (state.openGroup && hasOpenGroupCounts(state.openGroup)) {
    pushStableMessage(state, toSummaryMessage(state.openGroup, false));
  }
  state.openGroup = null;
}

function stepProgressTrail(state: ProgressTrailState, msg: ProgressMessage<Progress>, tools: Tools): void {
  if (!hasProgressMessage(msg.data)) {
    return;
  }
  const agentMsg = msg as ProgressMessage<AgentToolProgress>;

  if (process.env.USER_TYPE !== 'ant') {
    if (agentMsg.data.message.type !== 'user') {
      pushStableMessage(state, { type: 'original', message: agentMsg });
    }
    return;
  }

  if (agentMsg.data.message.type === 'assistant') {
    for (const c of agentMsg.data.message.message.content) {
      if (c.type === 'tool_use') {
        state.toolUseByID.set(c.id, c as ToolUseBlockParam);
      }
    }
  }

  const info = getSearchOrReadInfo(agentMsg, tools, state.toolUseByID);
  if (info && (info.isSearch || info.isRead || info.isREPL)) {
    if (!state.openGroup) {
      state.openGroup = {
        searchCount: 0,
        readCount: 0,
        replCount: 0,
        startUuid: agentMsg.uuid,
      };
    }
    if (agentMsg.data.message.type === 'user') {
      if (info.isSearch) {
        state.openGroup.searchCount++;
      } else if (info.isREPL) {
        state.openGroup.replCount++;
      } else if (info.isRead) {
        state.openGroup.readCount++;
      }
    }
  } else {
    flushOpenGroup(state);
    if (agentMsg.data.message.type !== 'user') {
      pushStableMessage(state, { type: 'original', message: agentMsg });
    }
  }
}

export function advanceProgressTrailState(
  state: ProgressTrailState,
  messages: ProgressMessage<Progress>[],
  tools: Tools,
): void {
  const needsReset =
    state.tools !== tools ||
    messages.length < state.processedSourceCount ||
    (state.processedSourceCount > 0 && messages[state.processedSourceCount - 1]?.uuid !== state.lastSourceUuid);
  if (needsReset) {
    Object.assign(state, createProgressTrailState());
    state.tools = tools;
  }
  for (let i = state.processedSourceCount; i < messages.length; i++) {
    const msg = messages[i]!;
    state.processedSourceCount = i + 1;
    state.lastSourceUuid = msg.uuid;
    stepProgressTrail(state, msg, tools);
  }
}

export function getProcessedProgressMessages(state: ProgressTrailState, isAgentRunning: boolean): ProcessedMessage[] {
  if (!state.openGroup || !hasOpenGroupCounts(state.openGroup)) {
    return state.stable;
  }
  return state.stable.concat(toSummaryMessage(state.openGroup, isAgentRunning));
}

const PROGRESS_TRAIL_CACHE_MAX = 64;
const progressTrailCacheSlot = new RootSessionSlot<Map<string, ProgressTrailState>>(() => new Map());

function getProgressTrailCache(): Map<string, ProgressTrailState> {
  return progressTrailCacheSlot.of(getBootstrapSession());
}

function getOrAdvanceProgressTrail(
  messages: ProgressMessage<Progress>[],
  tools: Tools,
  isAgentRunning: boolean,
): ProcessedMessage[] {
  const first = messages[0];
  if (!first) {
    return [];
  }
  const progressTrailCache = getProgressTrailCache();
  const key = String(first.parentToolUseID ?? first.uuid);
  let state = progressTrailCache.get(key);
  if (!state) {
    if (progressTrailCache.size >= PROGRESS_TRAIL_CACHE_MAX) {
      const oldestKey = progressTrailCache.keys().next().value;
      if (typeof oldestKey === 'string') {
        progressTrailCache.delete(oldestKey);
      }
    }
    state = createProgressTrailState();
    progressTrailCache.set(key, state);
  }
  advanceProgressTrailState(state, messages, tools);
  return getProcessedProgressMessages(state, isAgentRunning);
}

/**
 * Process progress messages to group consecutive search/read operations into summaries.
 * For ants only - returns original messages for non-ants.
 * @param isAgentRunning - If true, the last group is always marked as active (in progress)
 */
export function processProgressMessages(
  messages: ProgressMessage<Progress>[],
  tools: Tools,
  isAgentRunning: boolean,
): ProcessedMessage[] {
  const state = createProgressTrailState();
  advanceProgressTrailState(state, messages, tools);
  return getProcessedProgressMessages(state, isAgentRunning);
}

const ESTIMATED_LINES_PER_TOOL = 9;
const TERMINAL_BUFFER_LINES = 7;

type Output = AgentToolOutput;

export function AgentPromptDisplay({
  prompt,
  dim: _dim = false,
}: {
  prompt: string;
  theme?: ThemeName; // deprecated, kept for compatibility - Markdown uses useTheme internally
  dim?: boolean; // deprecated, kept for compatibility - dimColor cannot be applied to Box (Markdown returns Box)
}): React.ReactNode {
  return (
    <Box flexDirection="column">
      <Text color="success" bold>
        Prompt:
      </Text>
      <Box paddingLeft={2}>
        <Markdown>{prompt}</Markdown>
      </Box>
    </Box>
  );
}

export function AgentResponseDisplay({
  content,
}: {
  content: { type: string; text: string }[];
  theme?: ThemeName; // deprecated, kept for compatibility - Markdown uses useTheme internally
}): React.ReactNode {
  return (
    <Box flexDirection="column">
      <Text color="success" bold>
        Response:
      </Text>
      {content.map((block: { type: string; text: string }, index: number) => (
        <Box key={index} paddingLeft={2} marginTop={index === 0 ? 0 : 1}>
          <Markdown>{block.text}</Markdown>
        </Box>
      ))}
    </Box>
  );
}

type VerboseAgentTranscriptProps = {
  progressMessages: ProgressMessage<Progress>[];
  tools: Tools;
  verbose: boolean;
};

function VerboseAgentTranscript({ progressMessages, tools, verbose }: VerboseAgentTranscriptProps): React.ReactNode {
  const { lookups: agentLookups, inProgressToolUseIDs } = buildSubagentLookups(
    progressMessages
      .filter((pm): pm is ProgressMessage<AgentToolProgress> => hasProgressMessage(pm.data))
      .map(pm => pm.data),
  );

  // Filter out user tool_result messages that lack toolUseResult.
  // Subagent progress messages don't carry the parsed tool output,
  // so UserToolSuccessMessage returns null and MessageResponse renders
  // a bare ⎿ with no content.
  const filteredMessages = progressMessages.filter((pm): pm is ProgressMessage<AgentToolProgress> => {
    if (!hasProgressMessage(pm.data)) {
      return false;
    }
    const msg = pm.data.message;
    if (msg.type === 'user' && msg.toolUseResult === undefined) {
      return false;
    }
    return true;
  });

  return (
    <>
      {filteredMessages.map(progressMessage => (
        <MessageResponse key={progressMessage.uuid} height={1}>
          <MessageComponent
            message={progressMessage.data.message}
            lookups={agentLookups}
            addMargin={false}
            tools={tools}
            commands={[]}
            verbose={verbose}
            inProgressToolUseIDs={inProgressToolUseIDs}
            progressMessagesForMessage={[]}
            shouldAnimate={false}
            shouldShowDot={false}
            isTranscriptMode={false}
            isStatic={true}
          />
        </MessageResponse>
      ))}
    </>
  );
}

export function renderToolResultMessage(
  data: Output,
  progressMessagesForMessage: ProgressMessage<Progress>[],
  {
    tools,
    verbose,
    theme,
    isTranscriptMode = false,
    input,
  }: {
    tools: Tools;
    verbose: boolean;
    theme: ThemeName;
    isTranscriptMode?: boolean;
    input?: unknown;
  },
): React.ReactNode {
  // Remote-launched agents (ant-only) use a private output type not in the
  // public schema. Narrow via the internal discriminant.
  const internal = data as Output | RemoteLaunchedOutput;
  if (internal.status === 'remote_launched') {
    return (
      <Box flexDirection="column">
        <MessageResponse height={1}>
          <Text>
            Cloud agent launched{' '}
            <Text dimColor>
              · {internal.taskId} · {internal.sessionUrl}
            </Text>
          </Text>
        </MessageResponse>
      </Box>
    );
  }
  const inputSubagentType =
    typeof input === 'object' && input !== null && 'subagent_type' in input
      ? (input as { subagent_type?: unknown }).subagent_type
      : undefined;
  if (data.status === 'async_launched') {
    const { prompt } = data;
    const dataAgentType = 'agentType' in data ? (data as { agentType?: unknown }).agentType : undefined;
    return (
      <Box flexDirection="column">
        <MessageResponse height={1}>
          <Text>
            {!isTranscriptMode &&
            isWebFetchSubagentProgress(
              progressMessagesForMessage,
              isWebFetchAgentTypeName(dataAgentType) || isWebFetchAgentTypeName(inputSubagentType),
            )
              ? 'Fetching in background'
              : 'Backgrounded agent'}
            {!isTranscriptMode && (
              <Text dimColor>
                {' ('}
                <Byline>
                  <KeyboardShortcutHint shortcut="↓" action="manage" />
                  {prompt && (
                    <ConfigurableShortcutHint
                      action="app:toggleTranscript"
                      context="Global"
                      fallback="ctrl+o"
                      description="expand"
                    />
                  )}
                </Byline>
                {')'}
              </Text>
            )}
          </Text>
        </MessageResponse>
        {isTranscriptMode && prompt && (
          <MessageResponse>
            <AgentPromptDisplay prompt={prompt} theme={theme} />
          </MessageResponse>
        )}
      </Box>
    );
  }

  if (data.status !== 'completed') {
    return null;
  }

  // densable efo Fetch collapse: !transcript && Icn/SG → sOo + vot({bytes})
  if (
    !isTranscriptMode &&
    isWebFetchSubagentProgress(progressMessagesForMessage, isWebFetchAgentTypeName(data.agentType))
  ) {
    const { report } = splitWebFetchAgentReport(data.content ?? []);
    const bytes = report.reduce((n, block) => n + Buffer.byteLength(block.text ?? ''), 0);
    const received = (
      <MessageResponse height={1}>
        <Text>
          Received <Text bold>{formatFileSize(bytes)}</Text>
        </Text>
      </MessageResponse>
    );
    if (verbose) {
      return (
        <Box flexDirection="column">
          {received}
          <Box flexDirection="column">
            <Text>{report.map(block => block.text).join('\n')}</Text>
          </Box>
        </Box>
      );
    }
    return received;
  }

  const { totalDurationMs, totalToolUseCount, totalTokens, usage, content, prompt } = data;
  // Official 325 #1732: outside verbose mode (unless flagged), render only the
  // clean handbackReportText without internal markers or provenance notes.
  const handbackReportText =
    'handbackReportText' in data && typeof data.handbackReportText === 'string' ? data.handbackReportText : undefined;
  const handbackNote = 'handbackNote' in data && typeof data.handbackNote === 'string' ? data.handbackNote : undefined;
  const handbackFlagged = 'handbackFlagged' in data && data.handbackFlagged === true;
  const displayContent =
    handbackReportText !== undefined
      ? verbose || handbackFlagged
        ? [
            ...(handbackNote ? [{ type: 'text' as const, text: handbackNote }] : []),
            { type: 'text' as const, text: handbackReportText },
          ]
        : [{ type: 'text' as const, text: handbackReportText }]
      : content;
  const result = [
    totalToolUseCount === 1 ? '1 tool use' : `${totalToolUseCount} tool uses`,
    formatNumber(totalTokens) + ' tokens',
    formatDuration(totalDurationMs),
  ];

  const completionMessage = `Done (${result.join(' · ')})`;

  const finalAssistantMessage = createAssistantMessage({
    content: completionMessage,
    usage: { ...usage, inference_geo: null, iterations: null, speed: null } as unknown as BetaUsage,
  });

  return (
    <Box flexDirection="column">
      {isTranscriptMode && prompt && (
        <MessageResponse>
          <AgentPromptDisplay prompt={prompt} theme={theme} />
        </MessageResponse>
      )}
      {isTranscriptMode ? (
        <SubAgentProvider>
          <VerboseAgentTranscript progressMessages={progressMessagesForMessage} tools={tools} verbose={verbose} />
        </SubAgentProvider>
      ) : null}
      {isTranscriptMode && displayContent && displayContent.length > 0 && (
        <MessageResponse>
          <AgentResponseDisplay content={displayContent} theme={theme} />
        </MessageResponse>
      )}
      <MessageResponse height={1}>
        <MessageComponent
          message={finalAssistantMessage}
          lookups={EMPTY_LOOKUPS}
          addMargin={false}
          tools={tools}
          commands={[]}
          verbose={verbose}
          inProgressToolUseIDs={new Set()}
          progressMessagesForMessage={[]}
          shouldAnimate={false}
          shouldShowDot={false}
          isTranscriptMode={false}
          isStatic={true}
        />
      </MessageResponse>
      {!isTranscriptMode && (
        <Text dimColor>
          {'  '}
          <CtrlOToExpand />
        </Text>
      )}
    </Box>
  );
}

export function renderToolUseMessage({
  description,
  prompt,
}: Partial<{
  description: string;
  prompt: string;
}>): React.ReactNode {
  if (!description || !prompt) {
    return null;
  }
  return description.replace(/\s+/g, ' ').trim();
}

function extractModelsFromResult(toolUseResult: unknown): string[] {
  if (typeof toolUseResult !== 'object' || toolUseResult === null) {
    return [];
  }
  const rec = toolUseResult as Record<string, unknown>;
  if (Array.isArray(rec.modelsUsed)) {
    const models = rec.modelsUsed.filter((m): m is string => typeof m === 'string' && m.length > 0);
    if (models.length > 0) return models;
  }
  if (typeof rec.resolvedModel === 'string' && rec.resolvedModel.length > 0) {
    return [rec.resolvedModel];
  }
  if (rec.status === 'teammate_spawned' && typeof rec.model === 'string' && rec.model.length > 0) {
    return [parseUserSpecifiedModel(rec.model)];
  }
  return [];
}

function resolveModelsUsed(context?: {
  toolUseId?: string;
  toolUseResult?: unknown;
  progressMessages?: ReadonlyArray<ProgressMessage>;
}): string[] {
  let fromProgress: string[] = [];
  for (const pm of context?.progressMessages ?? []) {
    const data = pm.data as { type?: string; modelsUsed?: unknown } | undefined;
    if (data?.type === 'agent_progress' && Array.isArray(data.modelsUsed)) {
      const models = data.modelsUsed.filter((m): m is string => typeof m === 'string' && m.length > 0);
      if (models.length > 0) {
        fromProgress = models;
      }
    }
  }
  const fromResult = extractModelsFromResult(context?.toolUseResult);
  return fromResult.length > fromProgress.length ? fromResult : fromProgress;
}

export function renderToolUseTag(
  input: Partial<{
    description: string;
    prompt: string;
    subagent_type: string;
    model?: ModelAlias;
  }>,
  context?: {
    toolUseId?: string;
    toolUseResult?: unknown;
    progressMessages?: ReadonlyArray<ProgressMessage>;
  },
): React.ReactNode {
  const tags: React.ReactNode[] = [];
  const modelsUsed = resolveModelsUsed(context);

  if (modelsUsed.length > 1) {
    tags.push(
      <Box key="model" flexWrap="nowrap" marginLeft={1}>
        <Text dimColor>{modelsUsed.map(renderModelName).join(' → ')}</Text>
      </Box>,
    );
  } else if (input.model && (input.model as string) !== 'inherit') {
    const resolvedModel = modelsUsed[0];
    if (resolvedModel) {
      const mainModel = getMainLoopModel();
      const agentModel = parseUserSpecifiedModel(input.model);
      if (resolvedModel !== mainModel || agentModel !== resolvedModel) {
        tags.push(
          <Box key="model" flexWrap="nowrap" marginLeft={1}>
            <Text dimColor>{renderModelName(resolvedModel)}</Text>
          </Box>,
        );
      }
    }
  }

  if (tags.length === 0) {
    return null;
  }

  return <>{tags}</>;
}

const INITIALIZING_TEXT = 'Initializing…';

export function renderToolUseProgressMessage(
  progressMessages: ProgressMessage<Progress>[],
  {
    tools,
    verbose,
    terminalSize,
    inProgressToolCallCount,
    isTranscriptMode = false,
    hasEnded = false,
  }: {
    tools: Tools;
    verbose: boolean;
    terminalSize?: { columns: number; rows: number };
    inProgressToolCallCount?: number;
    isTranscriptMode?: boolean;
    hasEnded?: boolean;
  },
): React.ReactNode {
  if (!progressMessages.length) {
    // Official 2.1.326 #160: Do not show "Initializing…" on failed or refused calls.
    if (hasEnded) {
      return null;
    }
    return (
      <MessageResponse height={1}>
        <Text dimColor>{INITIALIZING_TEXT}</Text>
      </MessageResponse>
    );
  }

  if (!isTranscriptMode && isWebFetchSubagentProgress(progressMessages)) {
    return (
      <MessageResponse height={1}>
        <Text dimColor>Fetching…</Text>
      </MessageResponse>
    );
  }

  // #1549: Avoid high-frequency live announcements for running subagents in screen reader mode.
  if (!isTranscriptMode && isScreenReaderModeEnabled()) {
    return (
      <MessageResponse height={1}>
        <Text dimColor>Running…</Text>
      </MessageResponse>
    );
  }

  // Checks to see if we should show a super condensed progress message summary.
  // This prevents flickers when the terminal size is too small to render all the dynamic content
  const toolToolRenderLinesEstimate = (inProgressToolCallCount ?? 1) * ESTIMATED_LINES_PER_TOOL + TERMINAL_BUFFER_LINES;
  const shouldUseCondensedMode =
    !isTranscriptMode && terminalSize && terminalSize.rows && terminalSize.rows < toolToolRenderLinesEstimate;

  const getProgressStats = () => {
    const toolUseCount = count(progressMessages, msg => {
      if (!hasProgressMessage(msg.data)) {
        return false;
      }
      const message = msg.data.message;
      return message.message.content.some((content: BetaContentBlock) => content.type === 'tool_use');
    });

    const latestAssistant = progressMessages.findLast(
      (msg): msg is ProgressMessage<AgentToolProgress> =>
        hasProgressMessage(msg.data) &&
        msg.data.message.type === 'assistant' &&
        (msg.data.message as { isUnmetered?: boolean }).isUnmetered !== true,
    );

    let tokens = null;
    if (latestAssistant?.data.message.type === 'assistant') {
      const usage = latestAssistant.data.message.message.usage;
      tokens =
        (usage.cache_creation_input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) +
        usage.input_tokens +
        usage.output_tokens;
    }

    return { toolUseCount, tokens };
  };

  if (shouldUseCondensedMode) {
    const { toolUseCount, tokens } = getProgressStats();

    return (
      <MessageResponse height={1}>
        <Text dimColor>
          In progress… · <Text bold>{toolUseCount}</Text> tool {toolUseCount === 1 ? 'use' : 'uses'}
          {tokens && ` · ${formatNumber(tokens)} tokens`} ·{' '}
          <ConfigurableShortcutHint
            action="app:toggleTranscript"
            context="Global"
            fallback="ctrl+o"
            description="expand"
            parens
          />
        </Text>
      </MessageResponse>
    );
  }

  // Process messages incrementally to group consecutive search/read operations into summaries (ants only)
  // isAgentRunning=true since this is the progress view while the agent is still running
  const processedMessages = getOrAdvanceProgressTrail(progressMessages, tools, true);

  // For display, take the last few processed messages
  const displayedMessages = isTranscriptMode
    ? processedMessages
    : processedMessages.slice(-MAX_PROGRESS_MESSAGES_TO_SHOW);

  // Count hidden tool uses specifically (not all messages) to match the
  // final "Done (N tool uses)" count. Each tool use generates multiple
  // progress messages (tool_use + tool_result + text), so counting all
  // hidden messages inflates the number shown to the user.
  const hiddenMessages = isTranscriptMode
    ? []
    : processedMessages.slice(0, Math.max(0, processedMessages.length - MAX_PROGRESS_MESSAGES_TO_SHOW));
  const hiddenToolUseCount = count(hiddenMessages, m => {
    if (m.type === 'summary') {
      return m.searchCount + m.readCount + m.replCount > 0;
    }
    const data = m.message.data;
    if (!hasProgressMessage(data)) {
      return false;
    }
    return data.message.message.content.some((content: BetaContentBlock) => content.type === 'tool_use');
  });

  const firstData = progressMessages[0]?.data;
  const prompt = firstData && hasProgressMessage(firstData) ? firstData.prompt : undefined;

  // After grouping, displayedMessages can be empty when the only progress so
  // far is an assistant tool_use for a search/read op (grouped but not yet
  // counted, since counts increment on tool_result). Fall back to the
  // initializing text so MessageResponse doesn't render a bare ⎿.
  if (displayedMessages.length === 0 && !(isTranscriptMode && prompt)) {
    return (
      <MessageResponse height={1}>
        <Text dimColor>{INITIALIZING_TEXT}</Text>
      </MessageResponse>
    );
  }

  const { lookups: subagentLookups, inProgressToolUseIDs: collapsedInProgressIDs } = buildSubagentLookups(
    progressMessages
      .filter((pm): pm is ProgressMessage<AgentToolProgress> => hasProgressMessage(pm.data))
      .map(pm => pm.data),
  );

  return (
    <MessageResponse>
      <Box flexDirection="column">
        <SubAgentProvider>
          {isTranscriptMode && prompt && (
            <Box marginBottom={1}>
              <AgentPromptDisplay prompt={prompt} />
            </Box>
          )}
          {displayedMessages.map(processed => {
            if (processed.type === 'summary') {
              // Render summary for grouped search/read/REPL operations using shared formatting
              const summaryText = getSearchReadSummaryText(
                processed.searchCount,
                processed.readCount,
                processed.isActive,
                processed.replCount,
              );
              return (
                <Box key={processed.uuid} height={1} overflow="hidden">
                  <Text dimColor>{summaryText}</Text>
                </Box>
              );
            }
            // Render original message without height=1 wrapper so null
            // content (tool not found, renderToolUseMessage returns null)
            // doesn't leave a blank line. Tool call headers are single-line
            // anyway so truncation isn't needed.
            return (
              <MessageComponent
                key={processed.message.uuid}
                message={processed.message.data.message}
                lookups={subagentLookups}
                addMargin={false}
                tools={tools}
                commands={[]}
                verbose={verbose}
                inProgressToolUseIDs={collapsedInProgressIDs}
                progressMessagesForMessage={[]}
                shouldAnimate={false}
                shouldShowDot={false}
                style="condensed"
                isTranscriptMode={false}
                isStatic={true}
              />
            );
          })}
        </SubAgentProvider>
        <CollapsedListSummary count={hiddenToolUseCount} unit="tool use" expandable />
      </Box>
    </MessageResponse>
  );
}

export function renderToolUseRejectedMessage(
  input: { description: string; prompt: string; subagent_type: string },
  {
    progressMessagesForMessage,
    tools,
    verbose,
    isTranscriptMode,
  }: {
    columns: number;
    messages: Message[];
    style?: 'condensed';
    theme: ThemeName;
    progressMessagesForMessage: ProgressMessage<Progress>[];
    tools: Tools;
    verbose: boolean;
    isTranscriptMode?: boolean;
  },
): React.ReactNode {
  if (
    !isTranscriptMode &&
    isWebFetchSubagentProgress(progressMessagesForMessage, isWebFetchAgentTypeName(input?.subagent_type))
  ) {
    return <FallbackToolUseRejectedMessage />;
  }

  return (
    <>
      {renderToolUseProgressMessage(progressMessagesForMessage, {
        tools,
        verbose,
        isTranscriptMode,
        hasEnded: true,
      })}
      <FallbackToolUseRejectedMessage />
    </>
  );
}

export function renderToolUseErrorMessage(
  result: ToolResultBlockParam['content'],
  {
    progressMessagesForMessage,
    tools,
    verbose,
    isTranscriptMode,
    input,
  }: {
    progressMessagesForMessage: ProgressMessage<Progress>[];
    tools: Tools;
    verbose: boolean;
    isTranscriptMode?: boolean;
    input?: unknown;
  },
): React.ReactNode {
  const inputSubagentType =
    typeof input === 'object' && input !== null && 'subagent_type' in input
      ? (input as { subagent_type?: unknown }).subagent_type
      : undefined;
  if (
    !isTranscriptMode &&
    isWebFetchSubagentProgress(progressMessagesForMessage, isWebFetchAgentTypeName(inputSubagentType))
  ) {
    return <FallbackToolUseErrorMessage result={result} verbose={verbose} />;
  }

  return (
    <>
      {renderToolUseProgressMessage(progressMessagesForMessage, {
        tools,
        verbose,
        isTranscriptMode,
        hasEnded: true,
      })}
      <FallbackToolUseErrorMessage result={result} verbose={verbose} />
    </>
  );
}

function calculateAgentStats(progressMessages: ProgressMessage<Progress>[]): {
  toolUseCount: number;
  tokens: number | null;
} {
  const toolUseCount = count(progressMessages, msg => {
    if (!hasProgressMessage(msg.data)) {
      return false;
    }
    const message = msg.data.message;
    return (
      message.type === 'user' &&
      message.message.content.some((content: BetaContentBlock) => content.type === 'tool_result')
    );
  });

  const latestAssistant = progressMessages.findLast(
    (msg): msg is ProgressMessage<AgentToolProgress> =>
      hasProgressMessage(msg.data) &&
      msg.data.message.type === 'assistant' &&
      (msg.data.message as { isUnmetered?: boolean }).isUnmetered !== true,
  );

  let tokens = null;
  if (latestAssistant?.data.message.type === 'assistant') {
    const usage = latestAssistant.data.message.message.usage;
    tokens =
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      usage.input_tokens +
      usage.output_tokens;
  }

  return { toolUseCount, tokens };
}

type SafeParseAgentInput = {
  safeParse: (input: unknown) =>
    | {
        success: true;
        data: {
          name?: string;
          subagent_type?: string;
          description?: string;
          run_in_background?: boolean;
        };
      }
    | { success: false };
};

function parseFallbackAgentInput(input: unknown): ReturnType<SafeParseAgentInput['safeParse']> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { success: false };
  }
  const raw = input as Record<string, unknown>;
  if (typeof raw.description !== 'string' || typeof raw.prompt !== 'string') {
    return { success: false };
  }
  if (
    (raw.name !== undefined && typeof raw.name !== 'string') ||
    (raw.subagent_type !== undefined && typeof raw.subagent_type !== 'string') ||
    (raw.run_in_background !== undefined && typeof raw.run_in_background !== 'boolean')
  ) {
    return { success: false };
  }
  return {
    success: true,
    data: {
      name: raw.name,
      subagent_type: raw.subagent_type,
      description: raw.description,
      run_in_background: raw.run_in_background,
    },
  };
}

export function renderGroupedAgentToolUse(
  toolUses: Array<{
    param: ToolUseBlockParam;
    isResolved: boolean;
    isError: boolean;
    isInProgress: boolean;
    progressMessages: ProgressMessage<Progress>[];
    result?: {
      param: ToolResultBlockParam;
      output: unknown;
    };
  }>,
  options: {
    shouldAnimate: boolean;
    tools: Tools;
    addMargin?: boolean;
  },
  schema?: SafeParseAgentInput,
): React.ReactNode | null {
  const { shouldAnimate, tools, addMargin = true } = options;
  const agentToolSchema =
    schema ?? (findToolByName(tools, AGENT_TOOL_NAME)?.inputSchema as SafeParseAgentInput | undefined);

  // Calculate stats for each agent
  const agentStats = toolUses.map(({ param, isResolved, isError, progressMessages, result }) => {
    const stats = calculateAgentStats(progressMessages);
    const lastToolInfo = extractLastToolInfo(progressMessages, tools);
    const parsedInput: ReturnType<SafeParseAgentInput['safeParse']> = agentToolSchema
      ? agentToolSchema.safeParse(param.input)
      : parseFallbackAgentInput(param.input);

    const outputStatus = (result?.output as { status?: string } | undefined)?.status;
    // teammate_spawned is not part of the exported Output type (cast through unknown
    // for dead code elimination), so check via string comparison on the raw value
    const isTeammateSpawn = outputStatus === 'teammate_spawned';

    // For teammate spawns, show @name with type in parens and description as status
    let agentType: string;
    let description: string | undefined;
    let color: keyof Theme | undefined;
    let descriptionColor: keyof Theme | undefined;
    let taskDescription: string | undefined;
    if (isTeammateSpawn && parsedInput.success && parsedInput.data.name) {
      agentType = `@${parsedInput.data.name}`;
      const subagentType = parsedInput.data.subagent_type;
      description = isCustomSubagentType(subagentType) ? subagentType : undefined;
      taskDescription = parsedInput.data.description?.replace(/\s+/g, ' ').trim() || undefined;
      // Use the custom agent definition's color on the type, not the name
      descriptionColor = isCustomSubagentType(subagentType) ? getAgentColor(subagentType) : undefined;
    } else {
      agentType = parsedInput.success ? userFacingName(parsedInput.data) : 'Agent';
      description = parsedInput.success
        ? parsedInput.data.description?.replace(/\s+/g, ' ').trim() || undefined
        : undefined;
      color = parsedInput.success ? userFacingNameBackgroundColor(parsedInput.data) : undefined;
      taskDescription = undefined;
    }

    // Check if this was launched as a background agent OR backgrounded mid-execution.
    // densable ofo: only explicit `run_in_background === true` counts as launched async.
    const runInBackground = parsedInput.success
      ? (parsedInput.data as { run_in_background?: boolean }).run_in_background
      : undefined;
    const launchedAsAsync = parsedInput.success && runInBackground !== false;
    const backgroundedMidExecution = outputStatus === 'async_launched' || outputStatus === 'remote_launched';
    const isAsync = launchedAsAsync || backgroundedMidExecution || isTeammateSpawn;

    const name = parsedInput.success ? parsedInput.data.name : undefined;

    return {
      id: param.id,
      agentType,
      description,
      toolUseCount: stats.toolUseCount,
      tokens: stats.tokens,
      isResolved,
      isError,
      isAsync,
      color,
      descriptionColor,
      lastToolInfo,
      taskDescription,
      name,
    };
  });

  const anyUnresolved = toolUses.some(t => !t.isResolved);
  const anyError = toolUses.some(t => t.isError);
  const allComplete = !anyUnresolved;
  // Official 2.1.326 #113 (@318426800): Compute exact launched/finished count
  // across all parallel agents in the group (3+ included) without capping at 2.
  const doneCount = count(toolUses, t => t.isResolved && !t.isError);
  const countLabel = doneCount === toolUses.length ? doneCount : `${doneCount} of ${toolUses.length}`;

  // Check if all agents are the same type
  const allSameType = agentStats.length > 0 && agentStats.every(stat => stat.agentType === agentStats[0]?.agentType);
  const commonType = allSameType && agentStats[0]?.agentType !== 'Agent' ? agentStats[0]?.agentType : null;

  // Check if all resolved agents are async (background)
  const allAsync = agentStats.every(stat => stat.isAsync);

  return (
    <Box flexDirection="column" marginTop={addMargin ? 1 : 0}>
      <Box flexDirection="row">
        <ToolUseLoader shouldAnimate={shouldAnimate && anyUnresolved} isUnresolved={anyUnresolved} isError={anyError} />
        <Text>
          {allComplete ? (
            allAsync ? (
              <>
                <Text bold>{countLabel}</Text> background agents launched{' '}
                <Text dimColor>
                  <KeyboardShortcutHint shortcut="↓" action="manage" parens />
                </Text>
              </>
            ) : (
              <>
                <Text bold>{countLabel}</Text> {commonType ? `${commonType} agents` : 'agents'} finished
              </>
            )
          ) : (
            <>
              Running <Text bold>{toolUses.length}</Text> {commonType ? `${commonType} agents` : 'agents'}…
            </>
          )}{' '}
        </Text>
        {!allAsync && <CtrlOToExpand />}
      </Box>
      {agentStats.map((stat, index) => (
        <AgentProgressLine
          key={stat.id}
          agentType={stat.agentType}
          description={stat.description}
          descriptionColor={stat.descriptionColor}
          taskDescription={stat.taskDescription}
          toolUseCount={stat.toolUseCount}
          tokens={stat.tokens}
          color={stat.color}
          isLast={index === agentStats.length - 1}
          isResolved={stat.isResolved}
          isError={stat.isError}
          isAsync={stat.isAsync}
          shouldAnimate={shouldAnimate}
          lastToolInfo={stat.lastToolInfo}
          hideType={allSameType}
          name={stat.name}
        />
      ))}
    </Box>
  );
}

export function userFacingName(
  input:
    | Partial<{
        description: string;
        prompt: string;
        subagent_type: string;
        name: string;
        team_name: string;
      }>
    | undefined,
): string {
  if (input?.subagent_type && isWebFetchAgentTypeName(input.subagent_type)) {
    return 'Fetch';
  }
  if (input?.subagent_type && input.subagent_type !== GENERAL_PURPOSE_AGENT.agentType) {
    // Display "worker" agents as "Agent" for cleaner UI
    if (input.subagent_type === 'worker') {
      return 'Agent';
    }
    return input.subagent_type;
  }
  return 'Agent';
}

export function userFacingNameBackgroundColor(
  input: Partial<{ description: string; prompt: string; subagent_type: string }> | undefined,
): keyof Theme | undefined {
  if (!input?.subagent_type) {
    return undefined;
  }
  if (isWebFetchAgentTypeName(input.subagent_type)) {
    return undefined;
  }

  // Get the color for this agent
  return getAgentColor(input.subagent_type);
}

export function extractLastToolInfo(progressMessages: ProgressMessage<Progress>[], tools: Tools): string | null {
  // Build tool_use lookup from all progress messages (needed for reverse iteration)
  const toolUseByID = new Map<string, ToolUseBlockParam>();
  for (const pm of progressMessages) {
    if (!hasProgressMessage(pm.data)) {
      continue;
    }
    if (pm.data.message.type === 'assistant') {
      for (const c of pm.data.message.message.content) {
        if (c.type === 'tool_use') {
          toolUseByID.set(c.id, c as ToolUseBlockParam);
        }
      }
    }
  }

  // Count trailing consecutive search/read operations from the end
  let searchCount = 0;
  let readCount = 0;
  for (let i = progressMessages.length - 1; i >= 0; i--) {
    const msg = progressMessages[i]!;
    if (!hasProgressMessage(msg.data)) {
      continue;
    }
    if (!isToolUseOrResultMessage(msg)) {
      continue;
    }
    const info = getSearchOrReadInfo(msg, tools, toolUseByID);
    if (info && (info.isSearch || info.isRead)) {
      // Only count tool_result messages to avoid double counting
      if (msg.data.message.type === 'user') {
        if (info.isSearch) {
          searchCount++;
        } else if (info.isRead) {
          readCount++;
        }
      }
    } else if (!info?.isREPL) {
      break;
    }
  }

  if (searchCount + readCount >= 2) {
    return getSearchReadSummaryText(searchCount, readCount, true);
  }

  // Find the last non-REPL tool_result message
  const lastToolResult = progressMessages.findLast((msg): msg is ProgressMessage<AgentToolProgress> => {
    if (!hasProgressMessage(msg.data)) {
      return false;
    }
    const message = msg.data.message;
    if (message.type !== 'user') {
      return false;
    }
    const toolResult = message.message.content.find((c: BetaContentBlock) => c.type === 'tool_result');
    if (toolResult?.type !== 'tool_result') {
      return false;
    }
    const toolUse = toolUseByID.get(toolResult.tool_use_id);
    return getSearchOrReadFromContent(toolUse, tools)?.isREPL !== true;
  });

  if (lastToolResult?.data.message.type === 'user') {
    const toolResultBlock = lastToolResult.data.message.message.content.find(
      (c: BetaContentBlock) => c.type === 'tool_result',
    );

    if (toolResultBlock?.type === 'tool_result') {
      // Look up the corresponding tool_use — already indexed above
      const toolUseBlock = toolUseByID.get(toolResultBlock.tool_use_id);

      if (toolUseBlock) {
        const tool = findToolByName(tools, toolUseBlock.name);
        if (!tool) {
          return toolUseBlock.name; // Fallback to raw name
        }

        const input = toolUseBlock.input as Record<string, unknown>;
        const parsedInput = tool.inputSchema.safeParse(input);
        const parsedData = parsedInput.success ? parsedInput.data : undefined;

        try {
          const userFacingToolName = tool.userFacingName(parsedData);
          const summary = tool.getToolUseSummary?.(parsedData);
          return summary ? `${userFacingToolName}: ${summary}` : userFacingToolName;
        } catch {
          return toolUseBlock.name;
        }
      }
    }
  }

  return null;
}

function isCustomSubagentType(subagentType: string | undefined): subagentType is string {
  return Boolean(subagentType && subagentType !== GENERAL_PURPOSE_AGENT.agentType && subagentType !== 'worker');
}

import * as React from 'react';
import type { Command } from '../commands.js';
import { Box, Text } from '@anthropic/ink';
import { SentryErrorBoundary } from './SentryErrorBoundary.js';
import type { Screen } from '../screens/REPL.js';
import type { Tools } from '../Tool.js';
import type { RenderableMessage } from '../types/message.js';
import {
  getDisplayMessageFromCollapsed,
  getSearchExtraToolsOrReadInfo,
  getToolUseIdsFromCollapsedGroup,
  hasAnyToolInProgress,
} from '../utils/collapseReadSearch.js';
import {
  type buildMessageLookups,
  EMPTY_STRING_SET,
  getProgressMessagesFromLookup,
  getSiblingToolUseIDsFromLookup,
  getToolUseID,
  hasUnresolvedHooksFromLookup,
} from '../utils/messages.js';
import { hasThinkingContent, Message } from './Message.js';
import { resolveCollapsedGroupActiveState } from './messages/CollapsedReadSearchContent.js';

// Narrow the first element of MessageContent to a block with known shape.
type ContentBlock = {
  type: string;
  name?: string;
  input?: unknown;
  id?: string;
  text?: string;
  [key: string]: unknown;
};
const firstBlock = (content: unknown): ContentBlock | undefined => {
  if (!Array.isArray(content)) return undefined;
  const b = content[0];
  if (b == null || typeof b === 'string') return undefined;
  return b as ContentBlock;
};
import { MessageModel } from './MessageModel.js';
import { shouldRenderStatically } from './shouldRenderStatically.js';
import { MessageTimestamp, shouldShowMessageTimestamp } from './MessageTimestamp.js';
import { OffscreenFreeze } from './OffscreenFreeze.js';
import { getPluginNamedRowSite } from './markdownCodeBlockSiteRegistry.js';

export type Props = {
  message: RenderableMessage;
  /** Whether the previous message in renderableMessages is also a user message. */
  isUserContinuation: boolean;
  isSplitUserContinuation?: boolean;
  followsSpeakerLabel?: boolean;
  followsInboundLabel?: boolean;
  /**
   * Whether there is non-skippable content after this message in renderableMessages.
   * Only needs to be accurate for `collapsed_read_search` messages — used to decide
   * if the collapsed group spinner should stay active. Pass `false` otherwise.
   */
  hasContentAfter: boolean;
  tools: Tools;
  commands: Command[];
  verbose: boolean;
  inProgressToolUseIDs: Set<string>;
  streamingToolUseIDs: Set<string>;
  screen: Screen;
  canAnimate: boolean;
  onOpenRateLimitOptions?: () => void;
  lastThinkingBlockId?: string | ReadonlySet<string> | null;
  latestBashOutputUUID: string | null;
  columns: number;
  isLoading: boolean;
  lookups: ReturnType<typeof buildMessageLookups>;
  /** densable uko — silk_hinge && AppState.showMessageTimestamps */
  showMessageTimestamps?: boolean;
};

/**
 * Scans forward from `index+1` to check if any "real" content follows. Used to
 * decide whether a collapsed read/search group should stay in its active
 * (grey dot, present-tense "Reading…") state while the query is still loading.
 *
 * Exported so Messages.tsx can compute this once per message and pass the
 * result as a boolean prop — avoids passing the full `renderableMessages` array
 * to each MessageRow (which React Compiler would pin in the fiber's memoCache,
 * accumulating every historical version of the array ≈ 1-2MB over a 7-turn session).
 */
export function hasContentAfterIndex(
  messages: RenderableMessage[],
  index: number,
  tools: Tools,
  streamingToolUseIDs: Set<string>,
): boolean {
  for (let i = index + 1; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.type === 'assistant') {
      const content = firstBlock(msg.message.content);
      if (content?.type === 'thinking' || content?.type === 'redacted_thinking') {
        continue;
      }
      if (content?.type === 'tool_use') {
        if (getSearchExtraToolsOrReadInfo(content.name!, content.input, tools).isCollapsible) {
          continue;
        }
        // Non-collapsible tool uses appear in syntheticStreamingToolUseMessages
        // before their ID is added to inProgressToolUseIDs. Skip while streaming
        // to avoid briefly finalizing the read group.
        if (streamingToolUseIDs.has(content.id!)) {
          continue;
        }
      }
      return true;
    }
    if (msg?.type === 'system' || msg?.type === 'attachment') {
      continue;
    }
    // Tool results arrive while the collapsed group is still being built
    if (msg?.type === 'user') {
      const content = firstBlock(msg.message.content);
      if (content?.type === 'tool_result') {
        continue;
      }
    }
    // Collapsible grouped_tool_use messages arrive transiently before being
    // merged into the current collapsed group on the next render cycle
    if (msg?.type === 'grouped_tool_use') {
      const firstInput = firstBlock(msg.messages[0]?.message.content)?.input;
      if (getSearchExtraToolsOrReadInfo(msg.toolName, firstInput, tools).isCollapsible) {
        continue;
      }
    }
    return true;
  }
  return false;
}

function MessageRowImpl({
  message: msg,
  isUserContinuation,
  isSplitUserContinuation,
  followsSpeakerLabel = false,
  followsInboundLabel = false,
  hasContentAfter,
  tools,
  commands,
  verbose,
  inProgressToolUseIDs,
  streamingToolUseIDs,
  screen,
  canAnimate,
  onOpenRateLimitOptions,
  lastThinkingBlockId,
  latestBashOutputUUID,
  columns,
  isLoading,
  lookups,
  showMessageTimestamps = false,
}: Props): React.ReactNode {
  const isTranscriptMode = screen === 'transcript';
  const isGrouped = msg.type === 'grouped_tool_use';
  const isCollapsed = msg.type === 'collapsed_read_search';
  // Official 2.1.333 (#166): render named rows appended via `$.session.append({ name, data, content? })`.
  if (
    msg.type === 'attachment' &&
    'attachment' in msg &&
    msg.attachment &&
    typeof msg.attachment === 'object' &&
    (msg.attachment as { type?: string }).type === 'plugin_named_row'
  ) {
    const att = msg.attachment as {
      type: 'plugin_named_row';
      name?: string;
      text?: string;
      data?: unknown;
    };
    if (typeof att.name === 'string') {
      const NamedRowSite = getPluginNamedRowSite();
      if (NamedRowSite) {
        return (
          <NamedRowSite
            row={{
              uuid: msg.uuid,
              name: att.name,
              text: typeof att.text === 'string' ? att.text : '',
              data: att.data,
            }}
          />
        );
      }
    }
  }
  if (msg.type === 'work_segment' || msg.type === 'speaker_label' || msg.type === 'recap_fold') {
    return (
      <Message
        message={msg}
        lookups={lookups}
        addMargin={true}
        containerWidth={columns}
        tools={tools}
        commands={commands}
        verbose={verbose}
        inProgressToolUseIDs={inProgressToolUseIDs}
        progressMessagesForMessage={[]}
        shouldAnimate={false}
        shouldShowDot={false}
        isTranscriptMode={isTranscriptMode}
        isStatic={true}
        onOpenRateLimitOptions={onOpenRateLimitOptions}
        isUserContinuation={isUserContinuation}
        isSplitUserContinuation={isSplitUserContinuation}
        followsSpeakerLabel={followsSpeakerLabel}
        followsInboundLabel={followsInboundLabel}
        lastThinkingBlockId={lastThinkingBlockId ?? null}
        latestBashOutputUUID={latestBashOutputUUID}
      />
    );
  }

  // Official 2.1.326 #157: synchronize isActiveCollapsedGroup with
  // resolveCollapsedGroupActiveState so finished/resolved tool groups do not
  // revert to active "Running…" state while still loading or viewing panels.
  const isActiveCollapsedGroup =
    isCollapsed &&
    resolveCollapsedGroupActiveState({
      toolUseIds: getToolUseIdsFromCollapsedGroup(msg),
      inProgressToolUseIDs,
      lookups,
      isActiveGroupProp: hasAnyToolInProgress(msg, inProgressToolUseIDs) || (isLoading && !hasContentAfter),
      isViewedAgentTerminal: false,
    });

  const displayMsg = isGrouped ? msg.displayMessage : isCollapsed ? getDisplayMessageFromCollapsed(msg) : msg;

  const progressMessagesForMessage = isGrouped || isCollapsed ? [] : getProgressMessagesFromLookup(msg, lookups);

  const siblingToolUseIDs = isGrouped || isCollapsed ? EMPTY_STRING_SET : getSiblingToolUseIDsFromLookup(msg, lookups);

  const isStatic = shouldRenderStatically(
    msg,
    streamingToolUseIDs,
    inProgressToolUseIDs,
    siblingToolUseIDs,
    screen,
    lookups,
  );

  let shouldAnimate = false;
  if (canAnimate) {
    if (isGrouped) {
      shouldAnimate = msg.messages.some(m => {
        const content = firstBlock(m.message.content);
        return content?.type === 'tool_use' && inProgressToolUseIDs.has(content.id!);
      });
    } else if (isCollapsed) {
      shouldAnimate = hasAnyToolInProgress(msg, inProgressToolUseIDs);
    } else {
      const toolUseID = getToolUseID(msg);
      shouldAnimate = !toolUseID || inProgressToolUseIDs.has(toolUseID);
    }
  }

  // densable cko(...) || sko(...) — setting stamps live REPL; model only in transcript.
  const hasMetadata =
    shouldShowMessageTimestamp(displayMsg, isTranscriptMode, showMessageTimestamps, isSplitUserContinuation) ||
    (isTranscriptMode &&
      displayMsg.type === 'assistant' &&
      !!displayMsg.message?.model &&
      Array.isArray(displayMsg.message.content) &&
      (displayMsg.message.content as Array<{ type: string }>).some(c => c.type === 'text'));

  const messageEl = (
    <Message
      message={msg as Parameters<typeof Message>[0]['message']}
      lookups={lookups}
      addMargin={!hasMetadata}
      containerWidth={hasMetadata ? undefined : columns}
      tools={tools}
      commands={commands}
      verbose={verbose}
      inProgressToolUseIDs={inProgressToolUseIDs}
      progressMessagesForMessage={progressMessagesForMessage}
      shouldAnimate={shouldAnimate}
      shouldShowDot={true}
      isTranscriptMode={isTranscriptMode}
      isStatic={isStatic}
      onOpenRateLimitOptions={onOpenRateLimitOptions}
      isActiveCollapsedGroup={isActiveCollapsedGroup}
      isUserContinuation={isUserContinuation}
      isSplitUserContinuation={isSplitUserContinuation}
      followsSpeakerLabel={followsSpeakerLabel}
      followsInboundLabel={followsInboundLabel}
      hasMetadataHeader={hasMetadata}
      lastThinkingBlockId={lastThinkingBlockId ?? null}
      latestBashOutputUUID={latestBashOutputUUID}
    />
  );
  // OffscreenFreeze: the outer React.memo already bails for static messages,
  // so this only wraps rows that DO re-render — in-progress tools, collapsed
  // read/search spinners, bash elapsed timers. When those rows have scrolled
  // into terminal scrollback (non-fullscreen external builds), any content
  // change forces log-update.ts into a full terminal reset per tick. Freezing
  // returns the cached element ref so React bails and produces zero diff.
  if (!hasMetadata) {
    return <OffscreenFreeze>{messageEl}</OffscreenFreeze>;
  }
  // Margin on children, not here — else null items (hook_success etc.) get phantom 1-row spacing.
  return (
    <OffscreenFreeze>
      <Box width={columns} flexDirection="column">
        <Box flexDirection="row" justifyContent="flex-end" gap={1} marginTop={1}>
          <MessageTimestamp
            message={displayMsg}
            isTranscriptMode={isTranscriptMode}
            showMessageTimestamps={showMessageTimestamps}
            isSplitUserContinuation={isSplitUserContinuation}
          />
          <MessageModel message={displayMsg} isTranscriptMode={isTranscriptMode} />
        </Box>
        {messageEl}
      </Box>
    </OffscreenFreeze>
  );
}

/**
 * Checks if a message is "streaming" - i.e., its content may still be changing.
 * Exported for testing.
 */
export function isMessageStreaming(msg: RenderableMessage, streamingToolUseIDs: Set<string>): boolean {
  if (msg.type === 'grouped_tool_use') {
    return msg.messages.some(m => {
      const content = firstBlock(m.message.content);
      return content?.type === 'tool_use' && streamingToolUseIDs.has(content.id!);
    });
  }
  if (msg.type === 'collapsed_read_search') {
    const toolIds = getToolUseIdsFromCollapsedGroup(msg);
    return toolIds.some(id => streamingToolUseIDs.has(id));
  }
  if (msg.type === 'work_segment') return msg.isLive === true;
  if (msg.type === 'speaker_label' || msg.type === 'recap_fold') return false;
  const toolUseID = getToolUseID(msg);
  return !!toolUseID && streamingToolUseIDs.has(toolUseID);
}

/**
 * Checks if all tools in a message are resolved.
 * Exported for testing.
 */
export function allToolsResolved(msg: RenderableMessage, resolvedToolUseIDs: Set<string>): boolean {
  if (msg.type === 'grouped_tool_use') {
    return msg.messages.every(m => {
      const content = firstBlock(m.message.content);
      return content?.type === 'tool_use' && resolvedToolUseIDs.has(content.id!);
    });
  }
  if (msg.type === 'collapsed_read_search') {
    const toolIds = getToolUseIdsFromCollapsedGroup(msg);
    return toolIds.every(id => resolvedToolUseIDs.has(id));
  }
  if (msg.type === 'assistant') {
    const block = firstBlock(msg.message.content);
    if (block?.type === 'server_tool_use') {
      return resolvedToolUseIDs.has(block.id!);
    }
  }
  if (msg.type === 'work_segment') return msg.isLive !== true;
  if (msg.type === 'speaker_label' || msg.type === 'recap_fold') return true;
  const toolUseID = getToolUseID(msg);
  return !toolUseID || resolvedToolUseIDs.has(toolUseID);
}

/**
 * Conservative memo comparator that only bails out when we're CERTAIN
 * the message won't change. Fails safe by re-rendering when uncertain.
 *
 * densable has no uuid+text content-stable bail-out — different message
 * object refs always re-render (streaming dual-● is handled by store path).
 *
 * Exported for testing.
 */
export function areMessageRowPropsEqual(prev: Props, next: Props): boolean {
  // Different message reference = content may have changed, must re-render
  if (prev.message !== next.message) {
    return false;
  }

  // Screen mode change = re-render
  if (prev.screen !== next.screen) return false;

  // Verbose toggle changes thinking block visibility
  if (prev.verbose !== next.verbose) return false;

  // densable l10 — silk_hinge stamp chrome
  if (prev.showMessageTimestamps !== next.showMessageTimestamps) return false;

  if (
    prev.isUserContinuation !== next.isUserContinuation ||
    prev.isSplitUserContinuation !== next.isSplitUserContinuation ||
    prev.followsSpeakerLabel !== next.followsSpeakerLabel ||
    prev.followsInboundLabel !== next.followsInboundLabel
  ) {
    return false;
  }

  // collapsed_read_search is never static in prompt mode (matches shouldRenderStatically)
  if (prev.message.type === 'collapsed_read_search' && next.screen !== 'transcript') {
    return false;
  }

  // Width change affects Box layout
  if (prev.columns !== next.columns) return false;

  // latestBashOutputUUID affects rendering (full vs truncated output)
  const prevIsLatestBash = prev.latestBashOutputUUID === prev.message.uuid;
  const nextIsLatestBash = next.latestBashOutputUUID === next.message.uuid;
  if (prevIsLatestBash !== nextIsLatestBash) return false;

  // lastThinkingBlockId affects thinking block visibility only when neither
  // verbose nor transcript mode is active (both render all thinking blocks).
  if (
    !next.verbose &&
    next.screen !== 'transcript' &&
    prev.lastThinkingBlockId !== next.lastThinkingBlockId &&
    hasThinkingContent(next.message as Parameters<typeof hasThinkingContent>[0])
  ) {
    return false;
  }

  // Check if this message is still "in flight"
  const isStreaming = isMessageStreaming(prev.message, prev.streamingToolUseIDs);
  const isResolved = allToolsResolved(prev.message, prev.lookups.resolvedToolUseIDs);

  // Only bail out for truly static messages
  if (isStreaming || !isResolved) return false;

  // Align with shouldRenderStatically: keep transient while the tool is still
  // in progress or PostToolUse hooks are still producing progress updates.
  if (prev.message.type === 'user' || prev.message.type === 'assistant' || prev.message.type === 'attachment') {
    const toolUseID = getToolUseID(prev.message);
    if (
      toolUseID &&
      (prev.inProgressToolUseIDs.has(toolUseID) ||
        next.inProgressToolUseIDs.has(toolUseID) ||
        hasUnresolvedHooksFromLookup(toolUseID, 'PostToolUse', prev.lookups) ||
        hasUnresolvedHooksFromLookup(toolUseID, 'PostToolUse', next.lookups))
    ) {
      return false;
    }
  }

  // densable bT_: turn_duration briefHiddenCount can change under focus filter
  // even when the row is otherwise static (stamp is applied via new object, so
  // the reference check above usually catches it; keep field equality for
  // fidelity if the message object is reused with an updated stamp).
  if (
    prev.message.type === 'system' &&
    prev.message.subtype === 'turn_duration' &&
    next.message.type === 'system' &&
    next.message.subtype === 'turn_duration'
  ) {
    const prevHidden = (prev.message as { briefHiddenCount?: number }).briefHiddenCount;
    const nextHidden = (next.message as { briefHiddenCount?: number }).briefHiddenCount;
    if (prevHidden !== nextHidden) return false;
  }

  // Static message - safe to skip re-render
  return true;
}

/**
 * Official 2.1.334 (#436) `Kc`/`PR`: placeholder rendered when an individual
 * message throws during render so the rest of the session remains usable.
 */
function describeFallbackSender(message: RenderableMessage): string {
  try {
    if (
      (message.type === 'assistant' && !message.isApiErrorMessage) ||
      message.type === 'grouped_tool_use' ||
      message.type === 'collapsed_read_search'
    ) {
      return ' from Claude';
    }
    if (message.type === 'user') {
      const content = message.message?.content;
      if (
        Array.isArray(content) &&
        content.some(b => typeof b === 'object' && b !== null && b.type === 'tool_result')
      ) {
        return ' from a tool';
      }
      return ' from you';
    }
    return '';
  } catch {
    return '';
  }
}

export function MessageRowFallback({ message }: { message: RenderableMessage }): React.ReactNode {
  const from = describeFallbackSender(message);
  return (
    <Box marginTop={1} paddingLeft={2}>
      <Text dimColor>{`Couldn't show this message${from}. Claude may still read it.`}</Text>
    </Box>
  );
}

const UPDATE_LOOP_RE = /Maximum update depth exceeded|Minified React error #185;/;
const updateLoopsCaught = new Map<string, { times: number; error: Error }>();

function trackMessageRowError(uuid: string, error: Error): void {
  if (!UPDATE_LOOP_RE.test(error.message)) return;
  if (updateLoopsCaught.size === 0) {
    setImmediate(() => updateLoopsCaught.clear());
  }
  const times = (updateLoopsCaught.get(uuid)?.times ?? 0) + 1;
  updateLoopsCaught.set(uuid, { times, error });
}

function MessageRowGuarded(props: Props): React.ReactNode {
  const uuid = props.message.uuid ?? '';
  const loopState = updateLoopsCaught.get(uuid);
  if (loopState !== undefined && loopState.times >= 2) {
    throw loopState.error;
  }
  const resetKey = React.useMemo(
    () => [props.message, props.verbose, props.screen, props.columns, props.lookups, props.tools],
    [props.message, props.verbose, props.screen, props.columns, props.lookups, props.tools],
  );
  return (
    <SentryErrorBoundary
      name="MessageRow"
      resetKey={resetKey}
      fallback={<MessageRowFallback message={props.message} />}
      onError={err => trackMessageRowError(uuid, err)}
    >
      <MessageRowImpl {...props} />
    </SentryErrorBoundary>
  );
}

export const MessageRow = React.memo(MessageRowGuarded, areMessageRowPropsEqual);

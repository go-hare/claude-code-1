import { feature } from 'bun:bundle';
import type { BetaContentBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs';
import type {
  ImageBlockParam,
  TextBlockParam,
  ThinkingBlockParam,
  ToolResultBlockParam,
  ToolUseBlockParam,
} from '@anthropic-ai/sdk/resources/index.mjs';
import * as React from 'react';
import type { Command } from '../commands.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { Box, Divider } from '@anthropic/ink';
import { useAppState } from '../state/AppState.js';
import type { Tools } from '../Tool.js';
import { type ConnectorTextBlock, isConnectorTextBlock } from '../types/connectorText.js';
import type {
  AssistantMessage,
  AttachmentMessage as AttachmentMessageType,
  CollapsedReadSearchGroup as CollapsedReadSearchGroupType,
  GroupedToolUseMessage as GroupedToolUseMessageType,
  NormalizedUserMessage,
  ProgressMessage,
  RecapFoldMessage,
  SpeakerLabelMessage,
  SystemMessage,
  WorkSegmentMessage,
} from '../types/message.js';
import { type AdvisorBlock, isAdvisorBlock } from '../utils/advisor.js';
import { isFullscreenEnvEnabled } from '../utils/fullscreen.js';
import { logError } from '../utils/log.js';
import {
  getContentText,
  peerOrObserverDisplayName,
  shouldPaintAgentInboundRow,
  type buildMessageLookups,
} from '../utils/messages.js';
import { CompactSummary } from './CompactSummary.js';
import { AdvisorMessage } from './messages/AdvisorMessage.js';
import { AssistantRedactedThinkingMessage } from './messages/AssistantRedactedThinkingMessage.js';
import { AssistantTextMessage } from './messages/AssistantTextMessage.js';
import { AssistantNarrationMessage } from './messages/AssistantNarrationMessage.js';
import { AssistantThinkingMessage } from './messages/AssistantThinkingMessage.js';
import { leftoverQuizzicalShore, leftoverTut } from '../utils/collapseReadSearch.js';
import { AssistantToolUseMessage } from './messages/AssistantToolUseMessage.js';
import { AttachmentMessage } from './messages/AttachmentMessage.js';
import { CollapsedReadSearchContent } from './messages/CollapsedReadSearchContent.js';
import { CompactBoundaryMessage } from './messages/CompactBoundaryMessage.js';
import { GroupedToolUseContent } from './messages/GroupedToolUseContent.js';
import { SystemTextMessage } from './messages/SystemTextMessage.js';
import { UserCrossSessionMessage } from './messages/UserCrossSessionMessage.js';
import { isWebFetchAgentInboundMessage } from '../utils/webFetchAgentHelpers.js';
import { UserImageMessage } from './messages/UserImageMessage.js';
import { UserTextMessage } from './messages/UserTextMessage.js';
import { UserToolResultMessage } from './messages/UserToolResultMessage/UserToolResultMessage.js';
import { OffscreenFreeze } from './OffscreenFreeze.js';
import { ExpandShellOutputProvider } from './shell/ExpandShellOutputContext.js';

export type Props = {
  message:
    | NormalizedUserMessage
    | AssistantMessage
    | AttachmentMessageType
    | SystemMessage
    | GroupedToolUseMessageType
    | CollapsedReadSearchGroupType
    | WorkSegmentMessage
    | SpeakerLabelMessage
    | RecapFoldMessage;
  lookups: ReturnType<typeof buildMessageLookups>;
  // TODO: Find a way to remove this, and leave spacing to the consumer
  /** Absolute width for the container Box. When provided, eliminates a wrapper Box in the caller. */
  containerWidth?: number;
  addMargin: boolean;
  tools: Tools;
  commands: Command[];
  verbose: boolean;
  inProgressToolUseIDs: Set<string>;
  progressMessagesForMessage: ProgressMessage[];
  shouldAnimate: boolean;
  shouldShowDot: boolean;
  style?: 'condensed';
  width?: number | string;
  isTranscriptMode: boolean;
  isStatic: boolean;
  onOpenRateLimitOptions?: () => void;
  isActiveCollapsedGroup?: boolean;
  isUserContinuation?: boolean;
  isSplitUserContinuation?: boolean;
  hasMetadataHeader?: boolean;
  /** densable oC followsSpeakerLabel — previous renderable row is speaker_label. */
  followsSpeakerLabel?: boolean;
  /** densable oC followsInboundLabel — preceding speaker_label has speaker.kind === 'inbound'. */
  followsInboundLabel?: boolean;
  /** Last thinking block(s) (uuid:index) visible in transcript; Set = one per turn. */
  lastThinkingBlockId?: string | ReadonlySet<string> | null;
  /** UUID of the latest user bash output message (for auto-expanding) */
  latestBashOutputUUID?: string | null;
};

export type ResumedCompactBoundaryInfo = {
  leadsToSummary: boolean;
  savedIn?: string;
};

/**
 * Official Uu / eeo — extract resumed-session compaction metadata (savedIn /
 * leadsToSummary) when present on a compact_boundary system message.
 */
export function getResumedCompactBoundaryInfo(
  message: { compactMetadata?: unknown } | Record<string, unknown>,
): ResumedCompactBoundaryInfo | null {
  if (typeof message !== 'object' || message === null || !('compactMetadata' in message) || !message.compactMetadata) {
    return null;
  }
  const meta = message.compactMetadata as { savedIn?: string; leadsToSummary?: boolean };
  if (meta.savedIn === undefined && meta.leadsToSummary === undefined) {
    return null;
  }
  return {
    leadsToSummary: meta.leadsToSummary ?? false,
    ...(meta.savedIn !== undefined && { savedIn: meta.savedIn }),
  };
}

function MessageImpl({
  message,
  lookups,
  containerWidth,
  addMargin,
  tools,
  commands,
  verbose,
  inProgressToolUseIDs,
  progressMessagesForMessage,
  shouldAnimate,
  shouldShowDot,
  style,
  width,
  isTranscriptMode,
  onOpenRateLimitOptions,
  isActiveCollapsedGroup,
  isUserContinuation = false,
  isSplitUserContinuation = false,
  hasMetadataHeader = false,
  followsSpeakerLabel = false,
  followsInboundLabel = false,
  lastThinkingBlockId,
  latestBashOutputUUID,
}: Props): React.ReactNode {
  switch (message.type) {
    case 'attachment': {
      // densable oC: queued_command + uM(origin) paints Wr here — AttachmentMessage
      // never sees in-session peer/observer drains.
      const att = message.attachment as import('../utils/attachments.js').Attachment;
      if (att.type === 'queued_command') {
        const promptText = typeof att.prompt === 'string' ? att.prompt : (getContentText(att.prompt) ?? '');
        if (shouldPaintAgentInboundRow(att.origin, promptText)) {
          if (!isTranscriptMode && !verbose && isWebFetchAgentInboundMessage(att.origin, promptText)) {
            return null;
          }
          return (
            <Box flexDirection="column" width={containerWidth ?? '100%'}>
              <UserCrossSessionMessage
                addMargin={addMargin}
                param={{ type: 'text', text: promptText }}
                fromName={peerOrObserverDisplayName(att.origin)}
                fallbackLabel="agent"
                isTranscriptMode={isTranscriptMode}
                verbose={verbose}
                origin={att.origin}
                messageId={message.uuid}
                followsSpeakerLabel={followsSpeakerLabel || followsInboundLabel}
              />
            </Box>
          );
        }
      }
      return (
        <AttachmentMessage
          addMargin={addMargin}
          attachment={att}
          verbose={verbose}
          isTranscriptMode={isTranscriptMode}
        />
      );
    }
    case 'assistant': {
      // densable SFa / oC @207742127 — look up firstTextBlockUuidByMessageID so
      // normalized single-block assistant messages only apply displayContent on
      // the first text block of the API message, falling back to contentBlocks
      // findIndex when lookups lacks the entry.
      const apiMessageId = (message.message as { id?: string }).id;
      const contentBlocks = message.message.content as BetaContentBlock[];
      const firstTextUuid =
        apiMessageId !== undefined ? lookups.firstTextBlockUuidByMessageID.get(apiMessageId) : undefined;
      const firstTextBlockIndex = contentBlocks.findIndex(b => b.type === 'text');
      const isFirstTextForMessage = firstTextUuid === undefined || firstTextUuid === message.uuid;
      return (
        <Box flexDirection="column" width={containerWidth ?? '100%'}>
          {contentBlocks.map((_, index) => (
            <AssistantMessageBlock
              key={index}
              param={_}
              addMargin={addMargin}
              tools={tools}
              commands={commands}
              verbose={verbose}
              inProgressToolUseIDs={inProgressToolUseIDs}
              progressMessagesForMessage={progressMessagesForMessage}
              shouldAnimate={shouldAnimate}
              shouldShowDot={shouldShowDot}
              width={width}
              inProgressToolCallCount={inProgressToolUseIDs.size}
              isTranscriptMode={isTranscriptMode}
              lookups={lookups}
              onOpenRateLimitOptions={onOpenRateLimitOptions}
              thinkingBlockId={`${message.uuid}:${index}`}
              lastThinkingBlockId={lastThinkingBlockId}
              advisorModel={message.advisorModel as string | undefined}
              model={(message.message as { model?: string }).model}
              apiMessageId={apiMessageId}
              messageId={message.uuid}
              isFirstTextBlock={isFirstTextForMessage && index === firstTextBlockIndex}
              isApiError={message.isApiErrorMessage === true}
              apiErrorKind={(message as { error?: string }).error}
              apiError={(message as { apiError?: string }).apiError}
            />
          ))}
        </Box>
      );
    }
    case 'user': {
      if (message.isCompactSummary) {
        return <CompactSummary message={message} screen={isTranscriptMode ? 'transcript' : 'prompt'} />;
      }
      // Precompute the imageIndex prop for each content block. The previous
      // version incremented a counter inside the .map() callback, which
      // React Compiler bails on ("UpdateExpression to variables captured
      // within lambdas"). A plain for loop keeps the mutation out of a
      // closure so the compiler can memoize MessageImpl.
      const imageIndices: number[] = [];
      let imagePosition = 0;
      for (const param of message.message.content as Array<{ type: string }>) {
        if (param.type === 'image') {
          const id = message.imagePasteIds?.[imagePosition];
          imagePosition++;
          imageIndices.push(id ?? imagePosition);
        } else {
          imageIndices.push(imagePosition);
        }
      }
      // Check if this message is the latest bash output - if so, wrap content
      // with provider so OutputLine can show full output via context
      const isLatestBashOutput = latestBashOutputUUID === message.uuid;
      const content = (
        <Box flexDirection="column" width={containerWidth ?? '100%'}>
          {(
            message.message.content as Array<
              TextBlockParam | ImageBlockParam | ToolUseBlockParam | ToolResultBlockParam
            >
          ).map((param, index) => (
            <UserMessage
              key={index}
              message={message}
              addMargin={addMargin}
              tools={tools}
              progressMessagesForMessage={progressMessagesForMessage}
              param={param}
              style={style}
              verbose={verbose}
              imageIndex={imageIndices[index]!}
              isUserContinuation={isUserContinuation}
              isSplitUserContinuation={isSplitUserContinuation}
              hasMetadataHeader={hasMetadataHeader}
              followsSpeakerLabel={followsSpeakerLabel}
              followsInboundLabel={followsInboundLabel}
              lookups={lookups}
              isTranscriptMode={isTranscriptMode}
            />
          ))}
        </Box>
      );
      return isLatestBashOutput ? <ExpandShellOutputProvider>{content}</ExpandShellOutputProvider> : content;
    }
    case 'system':
      if (message.subtype === 'compact_boundary') {
        const resumedInfo = getResumedCompactBoundaryInfo(message);
        // Fullscreen keeps pre-compact messages in the ScrollBox for live
        // compactions (resumedInfo === null); resumed sessions still show the
        // boundary row with savedIn / summary info.
        if (isFullscreenEnvEnabled() && resumedInfo === null) {
          return null;
        }
        return <CompactBoundaryMessage leadsToSummary={resumedInfo?.leadsToSummary} savedIn={resumedInfo?.savedIn} />;
      }
      if (message.subtype === 'microcompact_boundary') {
        // Logged at creation time in createMicrocompactBoundaryMessage
        return null;
      }
      if (feature('HISTORY_SNIP')) {
        /* eslint-disable @typescript-eslint/no-require-imports */
        const { isSnipBoundaryMessage } =
          require('../services/compact/snipProjection.js') as typeof import('../services/compact/snipProjection.js');
        const { isSnipMarkerMessage } =
          require('../services/compact/snipCompact.js') as typeof import('../services/compact/snipCompact.js');
        /* eslint-enable @typescript-eslint/no-require-imports */
        if (isSnipBoundaryMessage(message)) {
          /* eslint-disable @typescript-eslint/no-require-imports */
          const { SnipBoundaryMessage } =
            require('./messages/SnipBoundaryMessage.js') as typeof import('./messages/SnipBoundaryMessage.js');
          /* eslint-enable @typescript-eslint/no-require-imports */
          return <SnipBoundaryMessage message={message} />;
        }
        if (isSnipMarkerMessage(message)) {
          // Internal registration marker — not user-facing. The boundary
          // message (above) is what shows when snips actually execute.
          return null;
        }
      }
      if (message.subtype === 'read_divider') {
        return (
          <Box marginTop={1} width="100%">
            <Divider title={String(message.content ?? '')} color="inactive" />
          </Box>
        );
      }
      if (message.subtype === 'local_command') {
        const commandRun =
          'commandRun' in message && message.commandRun !== null && typeof message.commandRun === 'object'
            ? (message.commandRun as { command?: string; args?: string })
            : undefined;
        return (
          <UserTextMessage
            addMargin={addMargin}
            param={{ type: 'text', text: String(message.content ?? '') }}
            verbose={verbose}
            isTranscriptMode={isTranscriptMode}
            requestId={message.uuid}
            messageId={message.uuid}
            commandRun={commandRun}
          />
        );
      }
      return (
        <SystemTextMessage
          message={message}
          addMargin={addMargin}
          verbose={verbose}
          isTranscriptMode={isTranscriptMode}
        />
      );
    case 'grouped_tool_use':
      return (
        <GroupedToolUseContent
          message={message}
          tools={tools}
          lookups={lookups}
          inProgressToolUseIDs={inProgressToolUseIDs}
          shouldAnimate={shouldAnimate}
          addMargin={addMargin}
        />
      );
    case 'collapsed_read_search': // OffscreenFreeze: the verb flips "Reading…"→"Read" when tools complete.
      // If the group has scrolled into scrollback by then, the update triggers
      // a full terminal reset (CC-1155). This component is never marked static
      // in prompt mode (shouldRenderStatically returns false to allow live
      // updates between API turns), so the memo can't help. Freeze when
      // offscreen — scrollback shows whatever state was visible when it left.
      return (
        <OffscreenFreeze>
          <CollapsedReadSearchContent
            message={message}
            inProgressToolUseIDs={inProgressToolUseIDs}
            shouldAnimate={shouldAnimate}
            // ctrl+o transcript mode should expand the group the same way
            // --verbose does, so recalled memories + tool details are visible.
            // AttachmentMessage.tsx's standalone relevant_memories branch
            // already checks (verbose || isTranscriptMode); this aligns the
            // collapsed-group path to match.
            verbose={verbose || isTranscriptMode}
            tools={tools}
            lookups={lookups}
            isActiveGroup={isActiveCollapsedGroup}
            addMargin={addMargin}
          />
        </OffscreenFreeze>
      );
    case 'work_segment':
    case 'speaker_label':
    case 'recap_fold':
      // densable oC: cowork UI kit (`ct`). Without it official returns null.
      return null;
  }
}

function UserMessage({
  message,
  addMargin,
  tools,
  progressMessagesForMessage,
  param,
  style,
  verbose,
  imageIndex,
  isUserContinuation,
  isSplitUserContinuation,
  hasMetadataHeader,
  followsSpeakerLabel,
  followsInboundLabel,
  lookups,
  isTranscriptMode,
}: {
  message: NormalizedUserMessage;
  addMargin: boolean;
  tools: Tools;
  progressMessagesForMessage: ProgressMessage[];
  param: TextBlockParam | ImageBlockParam | ToolUseBlockParam | ToolResultBlockParam;
  style?: 'condensed';
  verbose: boolean;
  imageIndex?: number;
  isUserContinuation: boolean;
  isSplitUserContinuation: boolean;
  hasMetadataHeader: boolean;
  followsSpeakerLabel: boolean;
  followsInboundLabel: boolean;
  lookups: ReturnType<typeof buildMessageLookups>;
  isTranscriptMode: boolean;
}): React.ReactNode {
  const { columns } = useTerminalSize();
  switch (param.type) {
    case 'text': {
      const stored = message.origin;
      // densable oC Wr uses raw origin (uM needs peer.senderTaskId).
      // TDe HAS origin is vzn(stored) — applied at PluginUserMessageSite.
      const origin = stored;
      const task = 'task' in message ? message.task : undefined;
      const from = 'from' in message ? message.from : undefined;
      const taskDelivery = 'taskDelivery' in message ? (message as { taskDelivery?: unknown }).taskDelivery : undefined;
      return (
        <UserTextMessage
          addMargin={addMargin}
          param={param}
          verbose={verbose}
          planContent={message.planContent as string | undefined}
          isTranscriptMode={isTranscriptMode}
          timestamp={message.timestamp as string | undefined}
          requestId={message.uuid}
          origin={origin}
          isExpanded={Boolean(verbose || isTranscriptMode)}
          followsSpeakerLabel={followsSpeakerLabel}
          followsInboundLabel={followsInboundLabel}
          {...(task !== undefined && { task })}
          {...(from !== undefined && { from })}
          {...(taskDelivery !== undefined && { taskDelivery })}
        />
      );
    }
    case 'image':
      // If previous message is user (text or image), this is a continuation - use connector
      // Otherwise this image starts a new user turn - use margin
      return (
        <UserImageMessage
          imageId={imageIndex}
          addMargin={addMargin && !isUserContinuation}
          startsUserTurn={hasMetadataHeader ? !isSplitUserContinuation : undefined}
          imageParam={param}
        />
      );
    case 'tool_result':
      return (
        <UserToolResultMessage
          param={param}
          message={message}
          lookups={lookups}
          progressMessagesForMessage={progressMessagesForMessage}
          style={style}
          tools={tools}
          verbose={verbose}
          width={columns - 5}
          isTranscriptMode={isTranscriptMode}
        />
      );
    default:
      return undefined;
  }
}

function AssistantMessageBlock({
  param,
  addMargin,
  tools,
  commands,
  verbose,
  inProgressToolUseIDs,
  progressMessagesForMessage,
  shouldAnimate,
  shouldShowDot,
  width,
  inProgressToolCallCount,
  isTranscriptMode,
  lookups,
  onOpenRateLimitOptions,
  advisorModel,
  model,
  apiMessageId,
  messageId,
  isFirstTextBlock,
  isApiError,
  apiErrorKind,
  apiError,
}: {
  param:
    | BetaContentBlock
    | ConnectorTextBlock
    | AdvisorBlock
    | TextBlockParam
    | ImageBlockParam
    | ThinkingBlockParam
    | ToolUseBlockParam
    | ToolResultBlockParam;
  addMargin: boolean;
  tools: Tools;
  commands: Command[];
  verbose: boolean;
  inProgressToolUseIDs: Set<string>;
  progressMessagesForMessage: ProgressMessage[];
  shouldAnimate: boolean;
  shouldShowDot: boolean;
  width?: number | string;
  inProgressToolCallCount?: number;
  isTranscriptMode: boolean;
  lookups: ReturnType<typeof buildMessageLookups>;
  onOpenRateLimitOptions?: () => void;
  /** ID of this content block's message:index for thinking block comparison */
  thinkingBlockId: string;
  /** Last thinking block(s); Set = one per turn. null means show all. */
  lastThinkingBlockId?: string | ReadonlySet<string> | null;
  advisorModel?: string;
  /** densable Za `L$n(p)` — assistant model for quizzical_shore. */
  model?: string;
  /** densable bFa — API message id for displayedMessageContent lookup */
  apiMessageId?: string;
  /** densable 2.1.289 `or` `xI("AssistantMessage")` requestId (message.uuid). */
  messageId?: string;
  /** First text block only receives SFa transformed text (aligns densable Tth) */
  isFirstTextBlock?: boolean;
  /** densable 2.1.243 #23 — pass through to AssistantTextMessage `Rle`. */
  isApiError?: boolean;
  /** densable 2.1.289 `ff` `z` — pass through to AssistantTextMessage `apiErrorKind`. */
  apiErrorKind?: string;
  /** Official 2.1.325 (#2260) — pass through `apiError` (e.g. `'dlp_request_denied'`). */
  apiError?: string;
}): React.ReactNode {
  // densable SFa = Uy(phH => text && bFa ? phH.displayedMessageContent[bFa] : void 0)
  // Guard: restored/partial AppState may omit displayedMessageContent.
  const displayedOverride = useAppState(s =>
    param.type === 'text' && apiMessageId !== undefined ? s.displayedMessageContent?.[apiMessageId] : undefined,
  );
  if (feature('CONNECTOR_TEXT')) {
    if (isConnectorTextBlock(param)) {
      return (
        <AssistantTextMessage
          param={{ type: 'text', text: param.connector_text }}
          addMargin={addMargin}
          shouldShowDot={shouldShowDot}
          verbose={verbose}
          width={width}
          onOpenRateLimitOptions={onOpenRateLimitOptions}
          isApiError={isApiError}
          apiErrorKind={apiErrorKind}
          apiError={apiError}
          messageId={messageId}
        />
      );
    }
  }
  switch (param.type) {
    case 'tool_use':
      return (
        <AssistantToolUseMessage
          param={param as ToolUseBlockParam}
          addMargin={addMargin}
          tools={tools}
          commands={commands}
          verbose={verbose}
          inProgressToolUseIDs={inProgressToolUseIDs}
          progressMessagesForMessage={progressMessagesForMessage}
          shouldAnimate={shouldAnimate}
          shouldShowDot={shouldShowDot}
          inProgressToolCallCount={inProgressToolCallCount}
          lookups={lookups}
          isTranscriptMode={isTranscriptMode}
        />
      );
    case 'text': {
      // densable ff @207752950: if (me !== void 0 && !R) { if (!ie) return null; ... }
      let textParam = param as TextBlockParam;
      if (displayedOverride !== undefined && !verbose) {
        if (!isFirstTextBlock) return null;
        textParam = { type: 'text', text: displayedOverride };
      }
      return (
        <AssistantTextMessage
          param={textParam}
          addMargin={addMargin}
          shouldShowDot={shouldShowDot}
          verbose={verbose}
          width={width}
          onOpenRateLimitOptions={onOpenRateLimitOptions}
          isApiError={isApiError}
          apiErrorKind={apiErrorKind}
          apiError={apiError}
          messageId={messageId}
        />
      );
    }
    case 'redacted_thinking':
      if (!isTranscriptMode && !verbose) {
        return null;
      }
      return <AssistantRedactedThinkingMessage addMargin={addMargin} />;
    case 'thinking': {
      // densable `Tut(l)` → Za; else `if(!U&&!R) return null` then Ss.
      const thinkingParam = param as
        | ThinkingBlockParam
        | {
            type: 'thinking';
            thinking: string;
            signature?: string;
          };
      if (leftoverTut(thinkingParam)) {
        return (
          <AssistantNarrationMessage
            param={thinkingParam}
            addMargin={addMargin}
            shouldShowDot={shouldShowDot}
            hideSummaryHint={leftoverQuizzicalShore(model)}
          />
        );
      }
      if (!isTranscriptMode && !verbose) {
        return null;
      }
      return (
        <AssistantThinkingMessage
          addMargin={addMargin}
          param={thinkingParam}
          isTranscriptMode={isTranscriptMode}
          verbose={verbose}
        />
      );
    }
    case 'server_tool_use':
    case 'advisor_tool_result':
      if (isAdvisorBlock(param)) {
        return (
          <AdvisorMessage
            block={param}
            addMargin={addMargin}
            resolvedToolUseIDs={lookups.resolvedToolUseIDs}
            erroredToolUseIDs={lookups.erroredToolUseIDs}
            shouldAnimate={shouldAnimate}
            verbose={verbose || isTranscriptMode}
            advisorModel={advisorModel}
          />
        );
      }
      logError(new Error(`Unable to render server tool block: ${param.type}`));
      return null;
    default:
      logError(new Error(`Unable to render message type: ${param.type}`));
      return null;
  }
}

export function hasThinkingContent(m: { type: string; message?: { content: Array<{ type: string }> } }): boolean {
  if (m.type !== 'assistant' || !m.message) return false;
  return m.message.content.some(b => b.type === 'thinking' || b.type === 'redacted_thinking');
}

/** Exported for testing */
export function areMessagePropsEqual(prev: Props, next: Props): boolean {
  if (prev.message.uuid !== next.message.uuid) return false;
  // Grouped tool uses and collapsed read/search groups keep the same synthetic
  // `uuid` (`grouped-${first.uuid}` / `collapsed-${first.uuid}`) as inner
  // messages/results grow. Do not silently bail out when the message object
  // reference changes (unchanged groups reuse the same reference via cache).
  if (
    (prev.message.type === 'grouped_tool_use' ||
      prev.message.type === 'collapsed_read_search' ||
      next.message.type === 'grouped_tool_use' ||
      next.message.type === 'collapsed_read_search') &&
    prev.message !== next.message
  ) {
    return false;
  }
  // Only re-render on lastThinkingBlockId change if this message actually
  // has thinking content — otherwise every message in scrollback re-renders
  // whenever hidePastThinking last-id changes (CC-941).
  if (
    prev.lastThinkingBlockId !== next.lastThinkingBlockId &&
    hasThinkingContent(next.message as Parameters<typeof hasThinkingContent>[0])
  ) {
    return false;
  }
  // Verbose toggle changes thinking block visibility/expansion
  if (prev.verbose !== next.verbose) return false;
  // Only re-render if this message's "is latest bash output" status changed,
  // not when the global latestBashOutputUUID changes to a different message
  const prevIsLatest = prev.latestBashOutputUUID === prev.message.uuid;
  const nextIsLatest = next.latestBashOutputUUID === next.message.uuid;
  if (prevIsLatest !== nextIsLatest) return false;
  if (prev.isTranscriptMode !== next.isTranscriptMode) return false;
  if (
    prev.isUserContinuation !== next.isUserContinuation ||
    prev.isSplitUserContinuation !== next.isSplitUserContinuation ||
    prev.followsSpeakerLabel !== next.followsSpeakerLabel ||
    prev.followsInboundLabel !== next.followsInboundLabel ||
    prev.hasMetadataHeader !== next.hasMetadataHeader ||
    prev.shouldShowDot !== next.shouldShowDot
  ) {
    return false;
  }
  // containerWidth is an absolute number in the no-metadata path (wrapper
  // Box is skipped). Static messages must re-render on terminal resize.
  if (prev.containerWidth !== next.containerWidth) return false;
  if (prev.isStatic && next.isStatic) {
    const prevBriefHiddenCount =
      prev.message.type === 'system' && prev.message.subtype === 'turn_duration'
        ? (prev.message as { briefHiddenCount?: number }).briefHiddenCount
        : undefined;
    const nextBriefHiddenCount =
      next.message.type === 'system' && next.message.subtype === 'turn_duration'
        ? (next.message as { briefHiddenCount?: number }).briefHiddenCount
        : undefined;
    return prevBriefHiddenCount === nextBriefHiddenCount;
  }
  return false;
}

export const Message = React.memo(MessageImpl, areMessagePropsEqual);

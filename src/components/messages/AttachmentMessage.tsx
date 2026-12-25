// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import React, { useMemo } from 'react';
import { Ansi, Box, StatusIcon, Text } from '@anthropic/ink';
import { FilePathLink } from '../FilePathLink.js';
import { toInkColor } from '../../utils/ink.js';
import type { Attachment } from 'src/utils/attachments.js';
import type { NullRenderingAttachmentType } from './nullRenderingAttachments.js';
import { useAppState } from '../../state/AppState.js';
import { getDisplayPath } from 'src/utils/file.js';
import { formatDuration, formatFileSize, formatNumber } from 'src/utils/format.js';
import { MessageResponse } from '../MessageResponse.js';
import { basename, sep } from 'path';
import { UserTextMessage } from './UserTextMessage.js';
import { DiagnosticsDisplay } from '../DiagnosticsDisplay.js';
import { getContentText } from 'src/utils/messages.js';
import type { Theme } from 'src/utils/theme.js';
import { UserImageMessage } from './UserImageMessage.js';

import { jsonParse } from '../../utils/slowOperations.js';
import { uniq } from '../../utils/array.js';
import { plural } from '../../utils/stringUtils.js';
import { isEnvTruthy } from '../../utils/envUtils.js';
import { isAgentSwarmsEnabled } from '../../utils/agentSwarmsEnabled.js';
import { tryRenderPlanApprovalMessage, formatTeammateMessageContent } from './PlanApprovalMessage.js';
import { BLACK_CIRCLE } from '../../constants/figures.js';
import { TeammateMessageContent } from './UserTeammateMessage.js';
import { isShutdownApproved } from '../../utils/teammateMailbox.js';
import { CtrlOToExpand } from '../CtrlOToExpand.js';

import { feature } from 'bun:bundle';
import {
  formatWithheldMemoryLine,
  formatWithheldMore,
  withheldShown,
  type WithheldMemoryAttachmentEntry,
} from '../../utils/claudemd.js';
import { formatHookErrorOutput, HOOK_EXIT_127_PRETOOL_MESSAGE } from '../../utils/hooks/hookErrorDisplay.js';
import { useSelectedMessageBg } from '../messageActions.js';

type Props = {
  addMargin: boolean;
  attachment: Attachment;
  verbose: boolean;
  isTranscriptMode?: boolean;
};

export function AttachmentMessage({ attachment, addMargin, verbose, isTranscriptMode }: Props): React.ReactNode {
  const bg = useSelectedMessageBg();
  // Hoisted to mount-time — per-message component, re-renders on every scroll.
  const isDemoEnvRaw = useMemo(() => isEnvTruthy(process.env.IS_DEMO), []);
  const isDemoEnv = feature('EXPERIMENTAL_SKILL_SEARCH') ? isDemoEnvRaw : false;
  // Handle teammate_mailbox BEFORE switch
  if (isAgentSwarmsEnabled() && attachment.type === 'teammate_mailbox') {
    // Filter out idle notifications BEFORE counting - they are hidden in the UI
    // so showing them in the count would be confusing ("2 messages in mailbox:" with nothing shown)
    const visibleMessages = attachment.messages.filter(msg => {
      if (isShutdownApproved(msg.text)) {
        return false;
      }
      try {
        const parsed = jsonParse(msg.text);
        return parsed?.type !== 'idle_notification' && parsed?.type !== 'teammate_terminated';
      } catch {
        return true; // Non-JSON messages are visible
      }
    });

    if (visibleMessages.length === 0) {
      return null;
    }
    return (
      <Box flexDirection="column">
        {visibleMessages.map((msg, idx) => {
          // Try to parse as JSON for task_assignment messages
          let parsedMsg: {
            type?: string;
            taskId?: string;
            subject?: string;
            assignedBy?: string;
          } | null = null;
          try {
            parsedMsg = jsonParse(msg.text);
          } catch {
            // Not JSON, treat as plain text
          }

          if (parsedMsg?.type === 'task_assignment') {
            return (
              <Box key={idx} paddingLeft={2}>
                <Text>{BLACK_CIRCLE} </Text>
                <Text>Task assigned: </Text>
                <Text bold>#{parsedMsg.taskId}</Text>
                <Text> - {parsedMsg.subject}</Text>
                <Text dimColor> (from {parsedMsg.assignedBy || msg.from})</Text>
              </Box>
            );
          }

          // Note: idle_notification messages already filtered out above

          // Try to render as plan approval message (request or response)
          const planApprovalElement = tryRenderPlanApprovalMessage(msg.text, msg.from);
          if (planApprovalElement) {
            return <React.Fragment key={idx}>{planApprovalElement}</React.Fragment>;
          }

          // Plain text message - sender header with chevron, truncated content
          const inkColor = toInkColor(msg.color);
          const formattedContent = formatTeammateMessageContent(msg.text) ?? msg.text;
          return (
            <TeammateMessageContent
              key={idx}
              displayName={msg.from}
              inkColor={inkColor}
              content={formattedContent}
              summary={msg.summary}
              isTranscriptMode={isTranscriptMode}
            />
          );
        })}
      </Box>
    );
  }

  // skill_discovery rendered here (not in the switch) so the 'skill_discovery'
  // string literal stays inside a feature()-guarded block. A case label can't
  // be conditionally eliminated; an if-body can.
  if (feature('EXPERIMENTAL_SKILL_SEARCH')) {
    if (attachment.type === 'skill_discovery') {
      if (attachment.skills.length === 0) return null;
      // Ant users get shortIds inline so they can /skill-feedback while the
      // turn is still fresh. External users (when this un-gates) just see
      // names — shortId is undefined outside ant builds anyway.
      const names = attachment.skills.map(s => (s.shortId ? `${s.name} [${s.shortId}]` : s.name)).join(', ');
      const firstId = attachment.skills[0]?.shortId;
      const hint =
        process.env.USER_TYPE === 'ant' && !isDemoEnv && firstId
          ? ` · /skill-feedback ${firstId} 1=wrong 2=noisy 3=good [comment]`
          : '';
      return (
        <Line>
          <Text bold>{attachment.skills.length}</Text> relevant {plural(attachment.skills.length, 'skill')}: {names}
          {hint && <Text dimColor>{hint}</Text>}
        </Line>
      );
    }
  }

  // tool_discovery rendered here (not in the switch) so the 'tool_discovery'
  // string literal stays inside a feature()-guarded block.
  if (feature('EXPERIMENTAL_SEARCH_EXTRA_TOOLS')) {
    if (attachment.type === 'tool_discovery') {
      if (attachment.tools.length === 0) return null;
      const names = attachment.tools.map(t => t.name).join(', ');
      return (
        <Line>
          <Text dimColor>Discovered tools: </Text>
          <Text>{names}</Text>
        </Line>
      );
    }
  }

  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- teammate_mailbox/skill_discovery/tool_discovery handled before switch
  switch (attachment.type) {
    case 'directory':
      return (
        <Line>
          Listed directory <Text bold>{attachment.displayPath + sep}</Text>
        </Line>
      );
    case 'file':
    case 'already_read_file':
      if (attachment.content.type === 'notebook') {
        return (
          <Line>
            Read <Text bold>{attachment.displayPath}</Text> ({attachment.content.file.cells.length} cells)
          </Line>
        );
      }
      if (attachment.content.type === 'file_unchanged') {
        return (
          <Line>
            Read <Text bold>{attachment.displayPath}</Text> (unchanged)
          </Line>
        );
      }
      return (
        <Line>
          Read <Text bold>{attachment.displayPath}</Text> (
          {attachment.content.type === 'text'
            ? `${attachment.content.file.numLines}${attachment.truncated ? '+' : ''} lines`
            : formatFileSize(attachment.content.file.originalSize)}
          )
        </Line>
      );
    case 'compact_file_reference':
      return (
        <Line>
          Referenced file <Text bold>{attachment.displayPath}</Text>
        </Line>
      );
    case 'at_mention_reference': {
      const label =
        attachment.unread === 'too_large'
          ? getDisplayPath(attachment.displayPath ?? attachment.mentions[0] ?? '')
          : attachment.mentions.join(', ');
      const reason =
        attachment.unread === 'unexamined'
          ? 'not read: could not be examined'
          : attachment.unread === 'too_large' && attachment.fileSize !== undefined
            ? `not read: too large, ${formatFileSize(attachment.fileSize)}`
            : attachment.unread === 'too_large'
              ? 'not read: too large'
              : 'not read';
      return (
        <Line>
          Referenced <Text bold>{label}</Text> ({reason})
        </Line>
      );
    }
    case 'pdf_reference':
      return (
        <Line>
          Referenced PDF <Text bold>{attachment.displayPath}</Text> (
          {attachment.pageCount === null
            ? 'page count unknown'
            : `${attachment.pageCount} ${plural(attachment.pageCount, 'page')}`}
          )
        </Line>
      );
    case 'selected_lines_in_ide':
      return (
        <Line>
          <Text aria-hidden>{'⧉ '}</Text>
          Selected <Text bold>{attachment.lineEnd - attachment.lineStart + 1}</Text> lines from{' '}
          <Text bold>{attachment.displayPath}</Text> in {attachment.ideName}
        </Line>
      );
    case 'selected_lines_in_diff':
      return (
        <Line>
          <Text aria-hidden>{'⧉ '}</Text>
          Selected <Text bold>{attachment.lineCount}</Text> {plural(attachment.lineCount, 'line')} from diff view
        </Line>
      );
    case 'nested_memory':
      return (
        <Line>
          Loaded <Text bold>{attachment.displayPath}</Text>
        </Line>
      );
    case 'withheld_memory':
      return <WithheldMemoryMessage entries={attachment.entries} />;
    case 'relevant_memories':
      // Usually absorbed into a CollapsedReadSearchGroup (collapseReadSearch.ts)
      // so this only renders when the preceding tool was non-collapsible (Edit,
      // Write) and no group was open. Match CollapsedReadSearchContent's style:
      // 2-space gutter, dim text, count only — filenames/content in ctrl+o.
      return (
        <Box flexDirection="column" marginTop={addMargin ? 1 : 0} backgroundColor={bg}>
          <Box flexDirection="row">
            <Box minWidth={2} />
            <Text dimColor>
              Recalled <Text bold>{attachment.memories.length}</Text>{' '}
              {attachment.memories.length === 1 ? 'memory' : 'memories'}
              {!isTranscriptMode && (
                <>
                  {' '}
                  <CtrlOToExpand />
                </>
              )}
            </Text>
          </Box>
          {(verbose || isTranscriptMode) &&
            attachment.memories.map(m => (
              <Box key={m.path} flexDirection="column">
                <MessageResponse>
                  <Text dimColor>
                    <FilePathLink filePath={m.path}>{basename(m.path)}</FilePathLink>
                  </Text>
                </MessageResponse>
                {isTranscriptMode && (
                  <Box paddingLeft={5}>
                    <Text>
                      <Ansi>{m.content}</Ansi>
                    </Text>
                  </Box>
                )}
              </Box>
            ))}
        </Box>
      );
    case 'dynamic_skill': {
      const skillCount = attachment.skillNames.length;
      return (
        <Line>
          Loaded{' '}
          <Text bold>
            {skillCount} {plural(skillCount, 'skill')}
          </Text>{' '}
          from <Text bold>{attachment.displayPath}</Text>
        </Line>
      );
    }
    case 'skill_listing': {
      if (attachment.isInitial) {
        return null;
      }
      return (
        <Line>
          <Text bold>{attachment.skillCount}</Text> {plural(attachment.skillCount, 'skill')} available
        </Line>
      );
    }
    case 'agent_listing_delta': {
      const added = uniq(attachment.addedTypes);
      if (attachment.isInitial || added.length === 0) {
        return null;
      }
      const count = added.length;
      return (
        <Line>
          <Text bold>{count}</Text> agent {plural(count, 'type')} available
        </Line>
      );
    }
    case 'queued_command': {
      const text = (
        typeof attachment.prompt === 'string' ? attachment.prompt : getContentText(attachment.prompt) || ''
      ).trim();
      const hasImages = attachment.imagePasteIds && attachment.imagePasteIds.length > 0;
      const origin = attachment.origin;
      return (
        <Box flexDirection="column">
          <UserTextMessage
            addMargin={addMargin}
            param={{ text, type: 'text' }}
            verbose={verbose}
            isTranscriptMode={isTranscriptMode}
            origin={origin}
          />
          {hasImages && attachment.imagePasteIds?.map(id => <UserImageMessage key={id} imageId={id} />)}
        </Box>
      );
    }
    case 'plan_file_reference':
      return <Line>Plan file referenced ({getDisplayPath(attachment.planFilePath)})</Line>;
    case 'invoked_skills': {
      if (attachment.skills.length === 0) {
        return null;
      }
      const skillNames = attachment.skills.map(s => s.name).join(', ');
      return <Line>Skills restored ({skillNames})</Line>;
    }
    case 'diagnostics':
      return <DiagnosticsDisplay attachment={attachment} verbose={verbose} isTranscriptMode={isTranscriptMode} />;
    case 'mcp_resource':
      return (
        <Line>
          Read MCP resource <Text bold>{attachment.name}</Text> from {attachment.server}
        </Line>
      );
    case 'command_permissions':
      // The skill success message is rendered by SkillTool's renderToolResultMessage,
      // so we don't render anything here to avoid duplicate messages.
      return null;
    case 'async_hook_response': {
      // Official 2.1.345 (#311): never swallow failed background hooks silently;
      // surface non-zero background hook failures visibly even outside verbose mode.
      const isFailed =
        attachment.hookFailed === true || (typeof attachment.exitCode === 'number' && attachment.exitCode !== 0);
      if (isFailed) {
        const expanded = verbose || isTranscriptMode === true;
        const formatted = formatHookErrorOutput(attachment.stderr, attachment.stdout, expanded);
        const exitSuffix = typeof attachment.exitCode === 'number' ? ` (exit ${attachment.exitCode})` : '';
        return (
          <HookStatusLine
            headline={`${attachment.hookName || attachment.hookEvent} background hook failed${exitSuffix}`}
            color="error"
            reason={formatted}
          />
        );
      }
      // SessionStart hook completions are only shown in verbose mode
      if (attachment.hookEvent === 'SessionStart' && !verbose) {
        return null;
      }
      // Generally hide async hook completion messages unless in verbose mode
      if (!verbose && !isTranscriptMode) {
        return null;
      }
      return (
        <Line>
          Async hook <Text bold>{attachment.hookEvent}</Text> completed
        </Line>
      );
    }
    case 'hook_blocking_error': {
      // Stop hooks are rendered as a summary in SystemStopHookSummaryMessage
      if (attachment.hookEvent === 'Stop' || attachment.hookEvent === 'SubagentStop') {
        return null;
      }
      // Official 2.1.326 #250 (`wo`): red headline + dimmed reason below
      const stderr = attachment.blockingError.blockingError.trim();
      return (
        <HookStatusLine headline={`${attachment.hookName} hook reported a problem`} color="error" reason={stderr} />
      );
    }
    case 'hook_non_blocking_error': {
      // Official 2.1.328 (@318299679): Stop hooks are rendered as a summary in
      // SystemStopHookSummaryMessage; SubagentStop non-blocking errors render here.
      if (attachment.hookEvent === 'Stop') {
        return null;
      }
      // Official 2.1.326 #53 & #250 (`Wm` + `wx` + `wo`): prefer real error line over
      // Node/Python stack-trace header, expand up to 10,000 chars on Ctrl+O, and
      // note exit 127 on PreToolUse.
      const expanded = verbose || isTranscriptMode === true;
      const formatted = formatHookErrorOutput(attachment.stderr, attachment.stdout, expanded);
      const exitCode =
        'exitCode' in attachment && typeof attachment.exitCode === 'number' ? attachment.exitCode : undefined;
      const reason =
        exitCode === 127 && attachment.hookEvent === 'PreToolUse'
          ? `${formatted}\n${HOOK_EXIT_127_PRETOOL_MESSAGE}`.trim()
          : formatted;
      return <HookStatusLine headline={`${attachment.hookName} hook failed`} color="error" reason={reason} />;
    }
    case 'hook_cancelled': {
      const cancelled = attachment as typeof attachment & {
        timedOut?: boolean;
        timeoutMs?: number;
      };
      if (cancelled.hookEvent !== 'UserPromptSubmit' || !cancelled.timedOut) {
        return null;
      }
      const timeoutStr = cancelled.timeoutMs
        ? cancelled.timeoutMs < 1000
          ? `${cancelled.timeoutMs}ms`
          : `${Math.round(cancelled.timeoutMs / 1000)}s`
        : undefined;
      const commandSuffix = cancelled.command ? ` [${cancelled.command}]` : '';
      const afterSuffix = timeoutStr !== undefined ? ` after ${timeoutStr}` : '';
      return (
        <HookStatusLine
          headline={`${cancelled.hookName} hook${commandSuffix} timed out${afterSuffix}`}
          color="error"
          reason={'Its output was discarded. Raise the hook\'s "timeout" to allow more time.'}
        />
      );
    }
    case 'hook_error_during_execution': {
      // Stop hooks are rendered as a summary in SystemStopHookSummaryMessage
      if (attachment.hookEvent === 'Stop' || attachment.hookEvent === 'SubagentStop') {
        return null;
      }
      const expanded = verbose || isTranscriptMode === true;
      const reason = formatHookErrorOutput(attachment.content, undefined, expanded);
      return <HookStatusLine headline={`${attachment.hookName} hook failed`} color="error" reason={reason} />;
    }
    case 'hook_success':
      // Full hook output is logged to debug log via hookEvents.ts
      return null;
    case 'hook_stopped_continuation':
      // Stop hooks are rendered as a summary in SystemStopHookSummaryMessage
      if (attachment.hookEvent === 'Stop' || attachment.hookEvent === 'SubagentStop') {
        return null;
      }
      return (
        <HookStatusLine
          headline={`${attachment.hookName} hook stopped Claude`}
          color="warning"
          reason={attachment.message}
        />
      );
    case 'hook_deferred_tool':
      return (
        <HookStatusLine
          headline={`${attachment.hookName} hook deferred ${attachment.toolName}`}
          color="warning"
          reason="Resume with -p --resume to continue."
        />
      );
    case 'hook_system_message':
      return (
        <Line>
          {attachment.hookName} says: {attachment.content}
        </Line>
      );
    case 'hook_permission_decision': {
      const action = attachment.decision === 'allow' ? 'Allowed' : 'Denied';
      return (
        <Line>
          {action} by <Text bold>{attachment.hookEvent}</Text> hook
        </Line>
      );
    }
    case 'task_status':
      return <TaskStatusMessage attachment={attachment} addMargin={addMargin} />;
    case 'teammate_shutdown_batch':
      return (
        <Box flexDirection="row" width="100%" marginTop={addMargin ? 1 : 0} backgroundColor={bg}>
          <Text aria-hidden dimColor>
            {BLACK_CIRCLE}{' '}
          </Text>
          <Text dimColor>
            {attachment.count} {plural(attachment.count, 'teammate')} shut down gracefully
          </Text>
        </Box>
      );
    case 'goal_status': {
      // densable 2.1.289 AttachmentMessage Ul `case"goal_status"`:
      // StatusIcon + label + (duration · turns · tokens); Goal:/Reason: only when verbose.
      if (attachment.sentinel) return null;
      const failed = attachment.failed === true;
      const unfinished = !failed && attachment.unfinished === true;
      const stats: string[] = [];
      if (attachment.met || failed || unfinished) {
        if (attachment.durationMs !== undefined) {
          stats.push(formatDuration(attachment.durationMs, { mostSignificantOnly: true }));
        }
        if (attachment.iterations !== undefined) {
          stats.push(`${attachment.iterations} ${plural(attachment.iterations, 'turn')}`);
        }
        if (attachment.tokens !== undefined) {
          stats.push(`${formatNumber(attachment.tokens)} tokens`);
        }
      }
      const suffix = stats.length > 0 ? ` (${stats.join(' · ')})` : '';
      const label = failed
        ? 'Goal could not be achieved'
        : unfinished
          ? 'Goal ended by its own stop rule'
          : attachment.met
            ? 'Goal achieved'
            : 'Goal not yet met… continuing';
      const iconStatus = failed ? 'error' : unfinished ? 'warning' : attachment.met ? 'success' : 'pending';
      // densable Ul: Goal/Reason expand only when verbose. Transcript keeps the hint.
      const expanded = verbose;
      return (
        <Box flexDirection="column" marginTop={addMargin ? 1 : 0}>
          <Text>
            <StatusIcon status={iconStatus} withSpace />
            <Text dimColor={!attachment.met && !failed} color={failed ? 'error' : undefined}>
              {label}
            </Text>
            {suffix ? <Text dimColor>{suffix}</Text> : null}
            {!expanded ? (
              <>
                {' '}
                <CtrlOToExpand />
              </>
            ) : null}
          </Text>
          {(failed || unfinished) && attachment.reason ? (
            <Box paddingLeft={2}>
              <Text dimColor wrap="wrap">
                {attachment.reason}
              </Text>
            </Box>
          ) : null}
          {expanded ? (
            <Box paddingLeft={2}>
              <Text dimColor wrap="wrap">
                Goal: {attachment.condition}
              </Text>
            </Box>
          ) : null}
          {expanded && !failed && !unfinished && attachment.reason ? (
            <Box paddingLeft={2}>
              <Text dimColor wrap="wrap">
                Reason: {attachment.reason}
              </Text>
            </Box>
          ) : null}
        </Box>
      );
    }
    default:
      // Exhaustiveness: every type reaching here must be in NULL_RENDERING_TYPES.
      // If TS errors, a new Attachment type was added without a case above AND
      // without an entry in NULL_RENDERING_TYPES — decide: render something (add
      // a case) or render nothing (add to the array). Messages.tsx pre-filters
      // these so this branch is defense-in-depth for other render paths.
      //
      // skill_discovery and teammate_mailbox are handled BEFORE the switch in
      // runtime-gated blocks (feature() / isAgentSwarmsEnabled()) that TS can't
      // narrow through — excluded here via type union (compile-time only, no emit).
      attachment.type satisfies
        | NullRenderingAttachmentType
        | 'skill_discovery'
        | 'tool_discovery'
        | 'teammate_mailbox'
        | 'bagel_console';
      return null;
  }
}

type TaskStatusAttachment = Extract<Attachment, { type: 'task_status' }>;

function WithheldMemoryMessage({ entries }: { entries: WithheldMemoryAttachmentEntry[] }): React.ReactNode {
  const { shown, more } = withheldShown(entries);
  return (
    <Box flexDirection="column">
      {shown.map((entry, idx) => {
        const line = formatWithheldMemoryLine(entry.why, entry.displayPath);
        return (
          <Line key={`${idx} ${entry.path}`}>
            {line.lead} <Text dimColor>{line.mark}</Text> <Text bold>{line.path}</Text>
          </Line>
        );
      })}
      {more > 0 ? (
        <Box>
          <Text dimColor>{formatWithheldMore(more)}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

function TaskStatusMessage({
  attachment,
  addMargin,
}: {
  attachment: TaskStatusAttachment;
  addMargin: boolean;
}): React.ReactNode {
  // For ants, killed task status is shown in the CoordinatorTaskPanel.
  // Don't render it again in the chat.
  if (process.env.USER_TYPE === 'ant' && attachment.status === 'killed') {
    return null;
  }

  // Only access teammate-specific code when swarms are enabled.
  // TeammateTaskStatus subscribes to AppState; by gating the mount we
  // avoid adding a store listener for every non-teammate attachment.
  if (isAgentSwarmsEnabled() && attachment.taskType === 'in_process_teammate') {
    return <TeammateTaskStatus attachment={attachment} addMargin={addMargin} />;
  }

  return <GenericTaskStatus attachment={attachment} addMargin={addMargin} />;
}

function GenericTaskStatus({
  attachment,
  addMargin,
}: {
  attachment: TaskStatusAttachment;
  addMargin: boolean;
}): React.ReactNode {
  const bg = useSelectedMessageBg();
  const statusText =
    attachment.status === 'completed'
      ? 'completed in background'
      : attachment.status === 'killed'
        ? 'stopped'
        : attachment.status === 'running'
          ? 'still running in background'
          : attachment.status;
  return (
    <Box flexDirection="row" width="100%" marginTop={addMargin ? 1 : 0} backgroundColor={bg}>
      <Text aria-hidden dimColor>
        {BLACK_CIRCLE}{' '}
      </Text>
      <Text dimColor>
        Task &quot;<Text bold>{attachment.description}</Text>&quot; {statusText}
      </Text>
    </Box>
  );
}

function TeammateTaskStatus({
  attachment,
  addMargin,
}: {
  attachment: TaskStatusAttachment;
  addMargin: boolean;
}): React.ReactNode {
  const bg = useSelectedMessageBg();
  // Narrow selector: only re-render when this specific task changes.
  const task = useAppState(s => s.tasks[attachment.taskId]);
  if (task?.type !== 'in_process_teammate') {
    // Fall through to generic rendering (task not yet in store, or wrong type)
    return <GenericTaskStatus attachment={attachment} addMargin={addMargin} />;
  }
  const agentColor = toInkColor(task.identity.color);
  const statusText = attachment.status === 'completed' ? 'shut down gracefully' : attachment.status;
  return (
    <Box flexDirection="row" width="100%" marginTop={addMargin ? 1 : 0} backgroundColor={bg}>
      <Text aria-hidden dimColor>
        {BLACK_CIRCLE}{' '}
      </Text>
      <Text dimColor>
        Teammate{' '}
        <Text color={agentColor} bold dimColor={false}>
          @{task.identity.agentName}
        </Text>{' '}
        {statusText}
      </Text>
    </Box>
  );
}

/**
 * Official 2.1.326 #250 (`wo`): non-dimmed colored headline (red for error,
 * yellow for warning) with dimmed reason shown underneath.
 */
function HookStatusLine({
  headline,
  color,
  reason,
}: {
  headline: string;
  color: keyof Theme;
  reason?: string;
}): React.ReactNode {
  const bg = useSelectedMessageBg();
  const trimmed = reason?.trim() ?? '';
  return (
    <Box backgroundColor={bg}>
      <MessageResponse>
        <Box flexDirection="column">
          <Text color={color} wrap="wrap">
            {headline}
          </Text>
          {trimmed !== '' ? (
            <Text dimColor wrap="wrap">
              <Ansi>{trimmed}</Ansi>
            </Text>
          ) : null}
        </Box>
      </MessageResponse>
    </Box>
  );
}

// We allow setting dimColor to false here to help work around the dim-bold bug.
// https://github.com/chalk/chalk/issues/290
function Line({
  dimColor = true,
  children,
  color,
}: {
  dimColor?: boolean;
  children: React.ReactNode;
  color?: keyof Theme;
}): React.ReactNode {
  const bg = useSelectedMessageBg();
  return (
    <Box backgroundColor={bg}>
      <MessageResponse>
        <Text color={color} dimColor={dimColor} wrap="wrap">
          {children}
        </Text>
      </MessageResponse>
    </Box>
  );
}

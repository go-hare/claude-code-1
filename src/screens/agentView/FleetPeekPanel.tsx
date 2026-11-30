import React, { useEffect, useMemo, useState } from 'react';
import { Box, Byline, KeyboardShortcutHint, Link, stringWidth, Text } from '@anthropic/ink';
import figures from 'figures';
import type { SessionEntry } from '../../cli/bg/engine.js';
import { LineView } from '../../components/LineView.js';
import { PrBadge } from '../../components/PrBadge.js';
import type { BgJobState } from '../../daemon/jobState.js';
import { formatDuration, formatNumber } from '../../utils/format.js';
import {
  countNewlines,
  deriveActivity,
  deriveBand,
  formatPeekDisplayText,
  getPeekReplyErrorOrHint,
  glyphColor,
  isApprovalPromptText,
  isFleetBhSettled,
  isSessionWaitingOnPermission,
  jobLabel,
  truncateLinesWithEllipsis,
} from '../fleetView/helpers.js';
import { fleetJobChildren, fleetPrStatuses, prReviewStateFromEntry } from '../fleetView/prStatuses.js';

/**
 * Official Il (@197656620) — Peek / Preview bottom overlay.
 */
export function FleetPeekPanel({
  session,
  jobState,
  liveStatus,
  isPending,
  deleteArmed,
  renamingOrGrouping,
  replyInput,
  replyCursor,
  peekMode,
  replyError,
  termWidth,
  termRows,
  heldInTerminal = false,
}: {
  session: SessionEntry;
  jobState: BgJobState | undefined;
  liveStatus: string | undefined;
  isPending: boolean;
  deleteArmed: boolean;
  renamingOrGrouping: boolean;
  replyInput: string;
  replyCursor: number;
  peekMode: 'prompt' | 'bash';
  replyError: string | null;
  termWidth: number;
  termRows: number;
  heldInTerminal?: boolean;
}): React.ReactElement {
  const [now, setNow] = useState(() => Date.now());
  const band = deriveBand(session);
  const activity = deriveActivity(session, fleetPrStatuses.prStatuses);
  const glyphBand = liveStatus === 'busy' ? 'active' : liveStatus === 'waiting' ? 'blocked' : band;
  const { color: waitingColor } = glyphColor(glyphBand, activity, session);

  const isTerminal =
    session.status === 'completed' ||
    session.status === 'done' ||
    session.status === 'failed' ||
    session.status === 'killed' ||
    session.status === 'stopped';
  const rawNeeds = !isTerminal ? (jobState?.needs ?? session.waitingFor ?? '').trim() || undefined : undefined;
  const questions =
    (jobState?.tempo === 'blocked' || band === 'blocked') && jobState?.block?.questions?.length
      ? jobState.block.questions
      : undefined;

  const children = useMemo(
    () => fleetJobChildren(jobState?.children ?? session.children),
    [jobState?.children, session.children],
  );
  const childHrefs = useMemo(() => children.map(c => c.href), [children]);

  const outputEntries = useMemo(() => {
    if (rawNeeds || !jobState?.output) return [];
    const isBareChildLink = (val: string): boolean =>
      childHrefs.some(href => {
        const at = val.indexOf(href);
        return at >= 0 && !/\w/.test(val[at + href.length] ?? '') && val.length - href.length < 16;
      });
    return Object.entries(jobState.output).filter(([, val]) => typeof val === 'string' && !isBareChildLink(val));
  }, [rawNeeds, jobState?.output, childHrefs]);

  const contentKind: 'questions' | 'needs' | 'output' | 'detail' = questions
    ? 'questions'
    : rawNeeds
      ? 'needs'
      : outputEntries.length > 0
        ? 'output'
        : 'detail';
  const isWaiting = contentKind === 'questions' || contentKind === 'needs';

  const updatedMs = useMemo(() => {
    const parsed = jobState?.updatedAt ? Date.parse(jobState.updatedAt) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : (session.updatedAt ?? session.startedAt);
  }, [jobState?.updatedAt, session.updatedAt, session.startedAt]);

  useEffect(() => {
    if (!isWaiting) return;
    const ms = Date.now() - updatedMs < 60_000 ? 1000 : 30_000;
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [isWaiting, updatedMs]);

  const waitingDuration = isWaiting ? formatDuration(Math.max(0, now - updatedMs), { mostSignificantOnly: true }) : '';
  const budgetText = useMemo(() => {
    const b = jobState?.budget;
    if (b && typeof b === 'object' && 'spent' in b && 'target' in b) {
      const spent = typeof b.spent === 'number' ? b.spent : 0;
      const target = typeof b.target === 'number' ? b.target : 0;
      if (target > 0 || spent > 0) {
        return `${formatNumber(spent)}/${formatNumber(target)} tokens`;
      }
    }
    return '';
  }, [jobState?.budget]);

  const isBash = peekMode === 'bash';
  const waitingOnPermission = isSessionWaitingOnPermission({
    status: session.status,
    backend: session.backend,
    tempo: jobState?.tempo ?? session.tempo,
    daemonState: session.daemonState,
    needs: rawNeeds,
    hasQuestions: Boolean(questions),
  });
  const preserveRawApproval = isApprovalPromptText(rawNeeds);
  const effectiveReplyError = getPeekReplyErrorOrHint({
    waitingOnPermission,
    replyInput,
    peekMode,
    replyError,
  });
  const suggestedReply =
    (jobState?.tempo === 'blocked' || band === 'blocked') && !questions && jobState?.suggestedReply
      ? jobState.suggestedReply.replace(/\s+/g, ' ').trim() || undefined
      : undefined;

  const questionRows = questions ? 2 + (questions[0]?.options.length ?? 0) : 0;
  // Official 2.1.299 (#574): show "safe mode · customizations are off" when --safe-mode was passed and not held in terminal.
  const isSafeMode =
    !heldInTerminal && ((jobState?.respawnFlags ?? session.respawnFlags)?.includes('--safe-mode') ?? false);
  const statusMetaRows = isWaiting || budgetText !== '' || isSafeMode ? 1 : 0;
  const replyNewlines = countNewlines(replyInput);
  const bodyMaxHeight = Math.max(
    5,
    termRows -
      8 -
      Math.min(children.length, 8) -
      questionRows -
      statusMetaRows -
      replyNewlines -
      (effectiveReplyError ? 1 : 0) -
      1,
  );
  const usedRows =
    (contentKind === 'questions'
      ? questionRows
      : contentKind === 'output'
        ? outputEntries.length * Math.min(3, bodyMaxHeight)
        : Math.min(5, bodyMaxHeight)) +
    statusMetaRows +
    replyNewlines +
    (effectiveReplyError ? 1 : 0) +
    1;
  const childCap = Math.max(8, termRows - 8 - usedRows);
  const visibleChildren = children.slice(0, childCap);
  const hiddenChildren = children.length - visibleChildren.length;
  const outputKeyWidth = Math.max(0, ...outputEntries.map(([k]) => stringWidth(k)));
  const contentWidth = Math.max(
    1,
    termWidth - 4 - (contentKind === 'output' && outputEntries.length > 1 ? outputKeyWidth + 2 : 0),
  );

  const detailText = (jobState?.detail ?? session.lastMessage ?? '').trim();
  const displayNeeds = rawNeeds
    ? truncateLinesWithEllipsis(
        formatPeekDisplayText(rawNeeds, { preserveRawMarkup: preserveRawApproval }),
        contentWidth,
        bodyMaxHeight,
      )
    : '';
  const displayDetail = detailText
    ? truncateLinesWithEllipsis(
        formatPeekDisplayText(detailText, { preserveRawMarkup: preserveRawApproval }),
        contentWidth,
        bodyMaxHeight,
      )
    : '';
  const isSettled = isFleetBhSettled({ state: session.daemonState, tempo: session.tempo });

  const placeholder = questions
    ? `press 1-${questions[0]?.options.length ?? 2} or type your answer`
    : suggestedReply && !isBash
      ? suggestedReply
      : waitingOnPermission && !isBash
        ? 'enter to open and answer'
        : 'reply';

  return (
    <Box position="absolute" bottom={0} left={0} right={0} flexDirection="column" opaque>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={isBash ? 'bashBorder' : undefined}
        borderDimColor={!isBash}
        paddingX={1}
        minHeight={5}
        width="100%"
      >
        {contentKind === 'questions' && questions ? (
          <Box flexDirection="column">
            <Box>
              <Box flexGrow={1} width={0}>
                <Text bold wrap="truncate">
                  {questions[0]!.question.replace(/\s+/g, ' ').trim()}
                </Text>
              </Box>
              {questions.length > 1 && (
                <Box flexShrink={0} paddingLeft={1}>
                  <Text dimColor>+{questions.length - 1} more · enter to open</Text>
                </Box>
              )}
            </Box>
            {questions[0]!.options.map((opt, idx) => (
              <Box key={opt.label} paddingLeft={2}>
                <Box width={3} flexShrink={0}>
                  <Text dimColor>{idx + 1}.</Text>
                </Box>
                <Box flexGrow={1} width={0}>
                  <Text wrap="truncate">
                    {opt.label.replace(/\s+/g, ' ').trim()}
                    {opt.description ? <Text dimColor> · {opt.description.replace(/\s+/g, ' ').trim()}</Text> : null}
                  </Text>
                </Box>
              </Box>
            ))}
          </Box>
        ) : contentKind === 'needs' ? (
          <Box maxHeight={bodyMaxHeight} overflowY="hidden">
            <Text wrap="wrap">{displayNeeds}</Text>
          </Box>
        ) : contentKind === 'output' ? (
          <Box flexDirection="column">
            {outputEntries.map(([key, val]) => (
              <Box key={key}>
                {outputEntries.length > 1 && (
                  <Box width={outputKeyWidth + 2} flexShrink={0}>
                    <Text dimColor>{key}</Text>
                  </Box>
                )}
                <Box flexGrow={1} width={0} maxHeight={bodyMaxHeight} overflowY="hidden">
                  <Text wrap="wrap">
                    {truncateLinesWithEllipsis(
                      formatPeekDisplayText(val, { preserveRawMarkup: preserveRawApproval }),
                      contentWidth,
                      bodyMaxHeight,
                    )}
                  </Text>
                </Box>
              </Box>
            ))}
          </Box>
        ) : (
          <Box maxHeight={bodyMaxHeight} overflowY="hidden">
            <Text wrap="wrap" dimColor={!displayDetail}>
              {displayDetail || jobLabel(session)}
            </Text>
          </Box>
        )}

        {visibleChildren.length > 0 && (
          <Box flexDirection="column">
            {visibleChildren.map(child => {
              const prMatch = /\/(?:pull|-\/merge_requests)\/(\d+)/.exec(child.href);
              const prNumber = prMatch ? Number(prMatch[1]) : undefined;
              const prEntry = fleetPrStatuses.prStatuses.get(child.href) ?? null;
              const isDraft = prEntry?.state === 'DRAFT';
              const reviewState = prReviewStateFromEntry(prEntry);
              const statusTokens: Array<{ text: string; color?: 'success' | 'error' | 'warning' | 'merged' }> = [];
              if (prEntry) {
                if (prEntry.state === 'MERGED') statusTokens.push({ text: 'merged', color: 'merged' });
                else if (prEntry.state === 'CLOSED') statusTokens.push({ text: 'closed', color: 'error' });
                else {
                  if (prEntry.checks.failed > 0) statusTokens.push({ text: 'checks failing', color: 'error' });
                  else if (prEntry.checks.pending > 0) statusTokens.push({ text: 'checks pending', color: 'warning' });
                  if (prEntry.review === 'APPROVED') statusTokens.push({ text: 'approved', color: 'success' });
                  else if (prEntry.review === 'CHANGES_REQUESTED') {
                    statusTokens.push({ text: 'changes requested', color: 'error' });
                  }
                }
              }
              return (
                <Box key={child.href}>
                  <Box flexGrow={1} width={0}>
                    <Text wrap="truncate">
                      {prNumber !== undefined ? (
                        <PrBadge
                          number={prNumber}
                          url={child.href}
                          reviewState={reviewState === 'draft' ? undefined : reviewState}
                        />
                      ) : (
                        <Text color={child.kind === 'frame' ? 'claude' : undefined} dimColor={child.kind !== 'frame'}>
                          {child.kind === 'frame' ? 'artifact' : 'PR'}
                        </Text>
                      )}
                      {prEntry?.title ? (
                        <>
                          {' '}
                          <Link url={child.href}>
                            <Text color={isDraft ? 'inactive' : undefined}>
                              {prEntry.title}
                              {isDraft ? ' (draft)' : ''}
                            </Text>
                          </Link>
                        </>
                      ) : null}
                    </Text>
                  </Box>
                  {prEntry && prEntry.additions + prEntry.deletions > 0 && (
                    <Box flexShrink={0} paddingLeft={1}>
                      <Link url={`${child.href}/files`}>
                        <Text>
                          <Text color="success">+{prEntry.additions}</Text>{' '}
                          <Text color="error">-{prEntry.deletions}</Text>
                        </Text>
                      </Link>
                    </Box>
                  )}
                  {statusTokens.length > 0 && (
                    <Box flexShrink={0} paddingLeft={1}>
                      {statusTokens.map((tok, i) => (
                        <React.Fragment key={i}>
                          {i > 0 && <Text> </Text>}
                          <Text color={tok.color} dimColor={!tok.color}>
                            {tok.text}
                          </Text>
                        </React.Fragment>
                      ))}
                    </Box>
                  )}
                </Box>
              );
            })}
            {hiddenChildren > 0 && (
              <Box paddingLeft={2}>
                <Text dimColor>… {hiddenChildren} more</Text>
              </Box>
            )}
          </Box>
        )}

        {statusMetaRows > 0 && (
          <Box paddingLeft={2}>
            <Text wrap="truncate">
              <Byline>
                {isWaiting && <Text color={(waitingColor ?? undefined) as never}>waiting {waitingDuration}</Text>}
                {budgetText !== '' && <Text dimColor>{budgetText}</Text>}
                {isSafeMode && <Text dimColor>safe mode</Text>}
                {isSafeMode && <Text dimColor>customizations are off</Text>}
              </Byline>
            </Text>
          </Box>
        )}

        <Box flexGrow={1} />
        <Box marginTop={1}>
          <LineView
            query={replyInput}
            cursorOffset={replyCursor}
            placeholder={placeholder}
            prefix={isBash ? '!' : figures.pointer}
            prefixColor={isBash ? 'bashBorder' : undefined}
            prefixDim={!replyInput.trim()}
            isFocused={!renamingOrGrouping}
            width="100%"
            borderless
          />
        </Box>
        {effectiveReplyError && (
          <Text color="error" dimColor wrap="truncate">
            {effectiveReplyError}
          </Text>
        )}
      </Box>

      <Box paddingLeft={2}>
        <Text dimColor>
          {renamingOrGrouping ? (
            <Byline>
              <KeyboardShortcutHint shortcut="enter" action="save" />
              <KeyboardShortcutHint shortcut="esc" action="cancel" />
            </Byline>
          ) : (
            <Byline>
              {isBash && <Text color="bashBorder">! for shell mode</Text>}
              {(replyInput.trim() || (!isBash && !isPending)) && (
                <KeyboardShortcutHint
                  shortcut="enter"
                  action={replyInput.trim() ? 'send' : isSettled ? 'resume' : 'open'}
                />
              )}
              <KeyboardShortcutHint shortcut={replyInput.trim() || isBash ? 'esc' : 'space'} action="close" />
              <KeyboardShortcutHint shortcut="ctrl+x" action={deleteArmed ? 'confirm' : 'remove'} />
            </Byline>
          )}
        </Text>
      </Box>
    </Box>
  );
}

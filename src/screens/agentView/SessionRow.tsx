import React from 'react';
import { Box, type DOMElement, stringWidth, Text, useSelection } from '@anthropic/ink';
import type { SessionEntry } from '../../cli/bg/engine.js';
import { PrBadge } from '../../components/PrBadge.js';
import { notifySelectionCopied, useSelectionClearKeybinding } from '../../components/ScrollKeybindingHandler.js';
import { useNotifications } from '../../context/notifications.js';
import { useCopyOnSelect, useSelectionBgColor } from '../../hooks/useCopyOnSelect.js';
import { isEnterpriseAdminConsoleSignIn } from '../../utils/auth.js';
import {
  FLEET_LOOP_KICK_TIMES,
  FLEET_NOT_DELETED_LABEL,
  fleetRowLogTailDetail,
  shouldShowDeleteRefusal,
} from '../fleetView/fhFields.js';
import {
  deriveActivity,
  deriveBand,
  FLEET_HELD_IN_TERMINAL_HINT,
  FLEET_HELD_IN_TERMINAL_LABEL,
  fleetDeleteActionForBackend,
  formatFleetRowWhen,
  glyphColor,
  jobLabel,
  pickIcon,
  sessionArtifactLabel,
  type FleetColumnWidths,
} from '../fleetView/helpers.js';
import { fleetPrStatuses } from '../fleetView/prStatuses.js';
import { AGENT_VIEW_EMPTY_HEADING, AGENT_VIEW_EMPTY_SUBTITLE, truncateFromStart } from './helpers.js';
import type { InlineGroupEditing } from './types.js';

/** Official 2.1.336 (#154): suppress `claude /login` hint in Enterprise Admin Console organizations. */
export function shouldShowAgentsNotSignedInHint(hasCredentials: boolean): boolean {
  return !hasCredentials && !isEnterpriseAdminConsoleSignIn();
}

/** Official 2.1.328 empty state (`chunk@307833918.js:121121..121550`). */
export function AgentViewEmptyState({
  hasCredentials,
  paddingLeft = 2,
}: {
  hasCredentials: boolean;
  paddingLeft?: number;
}): React.ReactElement {
  return (
    <Box paddingLeft={paddingLeft} marginTop={1} flexDirection="column">
      <Box flexDirection="column">
        <Text bold>{AGENT_VIEW_EMPTY_HEADING}</Text>
        <Text dimColor>{AGENT_VIEW_EMPTY_SUBTITLE}</Text>
      </Box>
      {shouldShowAgentsNotSignedInHint(hasCredentials) && (
        <Text color="warning" wrap={'truncate' as never}>
          Not signed in. Press <Text bold>l</Text> to sign in, or run <Text bold>claude /login</Text>.
        </Text>
      )}
      <Box marginTop={1} flexDirection="column">
        <Text dimColor>
          Start one with <Text color={'suggestion' as never}>+ new session</Text> above,
        </Text>
        <Text dimColor>
          or run <Text color={'suggestion' as never}>{'claude --bg "task"'}</Text> from any terminal,
        </Text>
        <Text dimColor>
          or <Text color={'suggestion' as never}>/fork</Text> a session you&apos;re already in.
        </Text>
      </Box>
    </Box>
  );
}

/**
 * Official To (@197626850): inline text editor with inverse cursor block.
 */
function renderInlineEditor(text: string, cursor: number, maxWidth: number, selected = false): React.ReactNode {
  if (selected && text) {
    const fitted = truncateFromStart(text, Math.max(maxWidth - 1, 1));
    return (
      <>
        <Text inverse>{fitted}</Text>
        <Text inverse> </Text>
      </>
    );
  }
  const safeCursor = Math.max(0, Math.min(text.length, cursor));
  let segStart = text.length;
  let segEnd = text.length;
  const segmenter = new Intl.Segmenter();
  for (const { segment, index } of segmenter.segment(text)) {
    if (index + segment.length > safeCursor) {
      segStart = index;
      segEnd = index + segment.length;
      break;
    }
  }
  const cursorChar = text.slice(segStart, segEnd) || ' ';
  const after = text.slice(segEnd);
  const before = truncateFromStart(
    text.slice(0, segStart),
    Math.max(0, maxWidth - stringWidth(cursorChar) - (after ? 1 : 0)),
  );
  return (
    <>
      <Text>{before}</Text>
      <Text inverse>{cursorChar}</Text>
      <Text>{after}</Text>
    </>
  );
}

/**
 * densable 2.1.234 FleetView selection chrome — y8i + _8i + h8i (+ toast via g8i).
 * `vvh` onKeyDownCapture is wired on AgentViewApp root Box (SEA E7=vvh(...)).
 * Must mount under AppStateProvider + KeybindingSetup (createRoot path).
 */
export function AgentsSelectionChrome({
  lastCopiedRef,
}: {
  lastCopiedRef: React.MutableRefObject<string | null>;
}): null {
  const selection = useSelection();
  const { addNotification } = useNotifications();
  useCopyOnSelect(selection, true, text => notifySelectionCopied(addNotification, text), lastCopiedRef);
  useSelectionBgColor(selection);
  useSelectionClearKeybinding(selection, true);
  return null;
}

export const SessionRow = React.memo(function SessionRow({
  session,
  isSelected,
  isOrigin,
  showSelectionBg,
  isRenaming,
  inlineRenaming,
  isDeletePending,
  isJustKilled,
  isUngroupPending,
  heldInTerminal,
  logTail,
  deleteRefused,
  loopKickCount,
  loopNextAt,
  liveStatus,
  renameValue,
  renameCursor,
  groupEditing,
  cols,
  termWidth,
  rowRef,
  onSelect,
  onOpen,
}: {
  session: SessionEntry;
  isSelected: boolean;
  /** Official isOrigin: session is the REPL/left-arrow origin (`initialJobId`). */
  isOrigin?: boolean;
  /**
   * Official pq: keyboard selection paints userMessageBackground; mouse-hover
   * selection (jH === index) skips the bg so the row is focused without fill.
   */
  showSelectionBg?: boolean;
  isRenaming: boolean;
  inlineRenaming?: boolean;
  isDeletePending: boolean;
  /** densable cy.justKilled — first Ctrl+X ran stop; second deletes. */
  isJustKilled?: boolean;
  isUngroupPending?: boolean;
  /** densable 2.1.248 #19 Wr — terminalHolderOf(job)!==void 0 */
  heldInTerminal?: boolean;
  /** Official Ss `logTail:nf[at.id]`. */
  logTail?: string;
  /** Official Ss `deleteRefused:Tl.get(at.id)`. */
  deleteRefused?: string;
  /** Official Ss `loopKickCount:Cs.get(sessionId)?.count`. */
  loopKickCount?: number;
  /** Official cl/Br `nextAt:Cs.get(sessionId)?.nextAt`. */
  loopNextAt?: number | null;
  /** Official Ss `status:xs(at)` — leftover glyph overlay only, not list grouping. */
  liveStatus?: string;
  renameValue: string;
  renameCursor?: number;
  groupEditing?: InlineGroupEditing;
  cols: FleetColumnWidths;
  termWidth: number;
  rowRef?: React.Ref<DOMElement>;
  onSelect?: () => void;
  onOpen?: () => void;
}): React.ReactElement {
  const band = deriveBand(session);
  const activity = deriveActivity(session, fleetPrStatuses.prStatuses);
  // Official yn(activity, tempo, liveStatus, Cf) — overlay live on glyph only.
  const glyphBand = liveStatus === 'busy' ? 'active' : liveStatus === 'waiting' ? 'blocked' : band;
  const { color, dim } = glyphColor(glyphBand, activity, session);
  const icon = pickIcon(band, activity, session.pinned);
  const name = jobLabel(session);
  const age = formatFleetRowWhen(session.startedAt, loopNextAt);
  const artifact = sessionArtifactLabel(session);

  // Official 2.1.328 (`chunk@307833918.js:109695`): ungroup | justKilled → "stopped · ctrl+x again to <action>" | "ctrl+x again to <action>".
  const deleteAction = fleetDeleteActionForBackend(session.engine);
  let detail = '';
  if (isUngroupPending) {
    detail = 'ctrl+x again to ungroup';
  } else if (isDeletePending) {
    detail = isJustKilled ? `stopped \u00b7 ctrl+x again to ${deleteAction}` : `ctrl+x again to ${deleteAction}`;
  } else if (shouldShowDeleteRefusal({ state: session.daemonState, tempo: session.tempo }, deleteRefused)) {
    detail = '';
  } else if (heldInTerminal) {
    detail = '';
  } else if (isOrigin && isSelected) {
    if (band === 'blocked') {
      const needs = session.waitingFor ?? session.lastMessage ?? '';
      detail = needs ? `${needs} \u00b7 \u2192` : '\u2192 to return';
    } else if (band === 'completed' && session.lastMessage) {
      detail = `${session.lastMessage} \u00b7 \u2192 to return`;
    } else {
      detail = '\u2192 to return';
    }
  } else if (band === 'blocked') {
    detail = session.waitingFor ?? session.lastMessage ?? '';
  } else {
    detail = fleetRowLogTailDetail({ state: session.daemonState, tempo: session.tempo }, session.lastMessage, logTail);
  }
  // Strip any ANSI escape sequences from detail (Official 2.1.333 #231: cap
  // prefix before regex scanning so huge session prompts never stall typing).
  const detailSlice = detail.length > 512 ? detail.slice(0, 512) : detail;
  detail = detailSlice
    .replace(
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal escapes
      /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-B]|\x1b\[[0-9;]*m|\x1b[>?][0-9]*[a-z]/g,
      '',
    )
    .trim();

  return (
    // Official xhO root is an un-sized flex row (no width="100%"). A 100% width
    // inside a padded list parent can overflow the terminal by 1 col and clip
    // the rightmost age unit ("19s" → "19", "1s" wraps to "s1").
    <Box
      ref={rowRef}
      backgroundColor={isSelected && showSelectionBg ? 'userMessageBackground' : undefined}
      onMouseEnter={onSelect}
      onClick={onOpen}
    >
      {/* Icon + Name column (fixed width — official $hO.label + 2) */}
      <Box width={cols.label + 2} flexShrink={0}>
        <Text wrap={'truncate' as never}>
          <Text color={(color ?? undefined) as never} dimColor={dim && !isSelected}>
            {isSelected ? '\u276F' : ' '}
            {icon}
            {'  '}
          </Text>
          <Text bold={!!isOrigin} dimColor={!isSelected && !isOrigin && !inlineRenaming && !isRenaming}>
            {inlineRenaming || isRenaming
              ? renderInlineEditor(renameValue, renameCursor ?? renameValue.length, cols.label)
              : name}
          </Text>
        </Text>
      </Box>
      {/* Detail column (flex) */}
      <Box flexGrow={1} width={0} paddingLeft={2}>
        {groupEditing ? (
          <Text wrap={'truncate' as never}>
            <Text dimColor>group: </Text>
            {renderInlineEditor(
              groupEditing.draft,
              groupEditing.cursor,
              Math.max(
                8,
                Math.max(
                  16,
                  termWidth - (cols.label + 2) - (cols.artifact > 0 ? cols.artifact + 4 : 0) - (cols.age + 4) - 4,
                ) -
                  stringWidth('group: ') -
                  (Math.max(
                    16,
                    termWidth - (cols.label + 2) - (cols.artifact > 0 ? cols.artifact + 4 : 0) - (cols.age + 4) - 4,
                  ) -
                    stringWidth('group: ') -
                    stringWidth(' (reserved name)') >=
                  24
                    ? stringWidth(' (reserved name)')
                    : 0),
              ),
              groupEditing.selected,
            )}
            {groupEditing.reserved ? (
              <Text color="error"> (reserved name)</Text>
            ) : Math.max(
                16,
                termWidth - (cols.label + 2) - (cols.artifact > 0 ? cols.artifact + 4 : 0) - (cols.age + 4) - 4,
              ) -
                stringWidth('group: ') -
                stringWidth(' (reserved name)') <
              24 ? null : groupEditing.isNew ? (
              <Text dimColor> (new group)</Text>
            ) : groupEditing.ungroup ? (
              <Text dimColor> (ungroup)</Text>
            ) : groupEditing.addTo ? (
              <Text dimColor> (add to {groupEditing.addTo})</Text>
            ) : null}
          </Text>
        ) : heldInTerminal && !isDeletePending && !isUngroupPending ? (
          <Text wrap={'truncate' as never}>
            <Text color={'suggestion' as never}>{FLEET_HELD_IN_TERMINAL_LABEL}</Text>
            <Text dimColor>{FLEET_HELD_IN_TERMINAL_HINT}</Text>
          </Text>
        ) : shouldShowDeleteRefusal({ state: session.daemonState, tempo: session.tempo }, deleteRefused) &&
          !isDeletePending &&
          !isUngroupPending ? (
          <Text wrap={'truncate' as never}>
            <Text color={'error' as never}>{FLEET_NOT_DELETED_LABEL}</Text>
            <Text dimColor>{` \u00b7 ${deleteRefused}`}</Text>
          </Text>
        ) : (
          <Text
            dimColor={!isDeletePending && !isUngroupPending}
            color={isUngroupPending ? ('warning' as never) : isDeletePending ? ('error' as never) : undefined}
            wrap={'truncate' as never}
          >
            {detail}
          </Text>
        )}
        {loopKickCount &&
        !groupEditing &&
        !isDeletePending &&
        !isUngroupPending &&
        !heldInTerminal &&
        !shouldShowDeleteRefusal({ state: session.daemonState, tempo: session.tempo }, deleteRefused) ? (
          <Box flexShrink={0} paddingLeft={1}>
            <Text dimColor>
              {FLEET_LOOP_KICK_TIMES}
              {loopKickCount}
            </Text>
          </Box>
        ) : null}
      </Box>
      {/* Artifact / PR column (official zhO; hidden when no PRs in list) */}
      {cols.artifact > 0 && (
        <Box width={cols.artifact + 2} flexShrink={0} paddingLeft={2}>
          {(session.prCount ?? 0) > 1 ? (
            <Text>
              <Text dimColor={!isSelected}>{session.prCount}</Text>
              <Text dimColor> PRs</Text>
            </Text>
          ) : session.prNumber !== undefined && session.prUrl ? (
            <PrBadge
              number={session.prNumber}
              url={session.prUrl}
              reviewState={session.prReviewState === 'draft' ? undefined : session.prReviewState}
            />
          ) : artifact ? (
            <Text dimColor={!isSelected}>{artifact}</Text>
          ) : null}
        </Box>
      )}
      {/* Age column (official $hO.age + 2, right-aligned) */}
      <Box width={cols.age + 2} flexShrink={0} paddingLeft={2} justifyContent="flex-end">
        <Text dimColor wrap={'truncate' as never}>
          {age}
        </Text>
      </Box>
      {isRenaming && <Text>{' \u2588'}</Text>}
    </Box>
  );
});

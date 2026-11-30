import React from 'react';
import { Box, type DOMElement, Text } from '@anthropic/ink';
import figures from 'figures';
import type { SessionEntry } from '../../cli/bg/engine.js';
import { getCwd } from '../../utils/cwd.js';
import { isFleetPastSessionsEnabled } from '../../utils/permissions/autoModeFlags.js';
import {
  fleetLiveStatus,
  type FleetDeleteRefusals,
  type FleetLogTails,
  type FleetLoopKicks,
  type FleetPendingJob,
  type FleetStatuses,
} from '../fleetView/fhFields.js';
import {
  deriveActivity,
  FLEET_STATE_GROUP_DESCRIPTIONS,
  fleetNewSessionRowOrigin,
  terminalHolderOf,
  type FleetColumnWidths,
  type FleetFlatRow,
  type FleetStateGroup,
} from '../fleetView/helpers.js';
import { fleetPrStatuses } from '../fleetView/prStatuses.js';
import { getAgentViewGroupHeaderLabel, RESERVED_GROUP_NAMES } from './helpers.js';
import { AgentViewEmptyState, SessionRow } from './SessionRow.js';
import type { AgentViewAction, GroupMode, ViewMode } from './types.js';

type AgentViewSessionListProps = {
  flatRows: FleetFlatRow[];
  selectedIndex: number;
  mouseSelectedIndex: number | null;
  focusedRowRef: React.RefObject<DOMElement | null>;
  groupSuggestionsRef: React.RefObject<DOMElement | null>;
  foldedGroups: ReadonlySet<string>;
  setFoldedGroups: React.Dispatch<React.SetStateAction<Set<string>>>;
  earlierExpanded: boolean;
  setEarlierExpanded: React.Dispatch<React.SetStateAction<boolean>>;
  setDoneCapExpanded: React.Dispatch<React.SetStateAction<boolean>>;
  groupMode: GroupMode;
  done: SessionEntry[];
  groupSessionCount: (group: string) => number;
  ungroupConfirmSessionId: string | null;
  deleteConfirmSessionId: string | null;
  justKilledSessionId: string | null;
  newSessionOpening: boolean;
  overlaidLoadLanded: boolean;
  error: string | null;
  hasCredentials: boolean;
  viewMode: ViewMode;
  groupValue: string;
  groupCursor: number;
  groupPristine: boolean;
  groupPickIdx: number;
  existingGroupNames: ReadonlySet<string>;
  matchingGroupSuggestions: string[];
  groupSuggestionsOpen: boolean;
  renameValue: string;
  renameCursor: number;
  isOriginSession: (s: SessionEntry) => boolean;
  terminalHolders: ReadonlyMap<string, number>;
  logTails: FleetLogTails;
  deleteRefusals: FleetDeleteRefusals;
  loopJobIds: ReadonlySet<string>;
  loopKicks: FleetLoopKicks;
  statuses: FleetStatuses;
  pendings: FleetPendingJob[];
  cols: FleetColumnWidths;
  termWidth: number;
  selectRowByMouse: (idx: number) => void;
  openNewSessionRow: (origin?: string) => Promise<void>;
  checkAndAttach: (
    short: string,
    session: SessionEntry,
    onActionCb: ((action: AgentViewAction) => void) | undefined,
    setErr: (msg: string | null) => void,
    trigger?: 'enter' | 'esc' | 'click',
  ) => Promise<void>;
  onAction?: (action: AgentViewAction) => void;
  setError: (msg: string | null) => void;
  filteredCount: number;
  dispatchInput: string;
  queryIsFilter: boolean;
  simpleView: boolean;
  earlierSessionsCount: number;
};

export function AgentViewSessionList({
  flatRows,
  selectedIndex,
  mouseSelectedIndex,
  focusedRowRef,
  groupSuggestionsRef,
  foldedGroups,
  setFoldedGroups,
  earlierExpanded,
  setEarlierExpanded,
  setDoneCapExpanded,
  groupMode,
  done,
  groupSessionCount,
  ungroupConfirmSessionId,
  deleteConfirmSessionId,
  justKilledSessionId,
  newSessionOpening,
  overlaidLoadLanded,
  error,
  hasCredentials,
  viewMode,
  groupValue,
  groupCursor,
  groupPristine,
  groupPickIdx,
  existingGroupNames,
  matchingGroupSuggestions,
  groupSuggestionsOpen,
  renameValue,
  renameCursor,
  isOriginSession,
  terminalHolders,
  logTails,
  deleteRefusals,
  loopJobIds,
  loopKicks,
  statuses,
  pendings,
  cols,
  termWidth,
  selectRowByMouse,
  openNewSessionRow,
  checkAndAttach,
  onAction,
  setError,
  filteredCount,
  dispatchInput,
  queryIsFilter,
  simpleView,
  earlierSessionsCount,
}: AgentViewSessionListProps): React.ReactElement {
  return (
    <Box flexDirection="column" paddingLeft={1}>
      {flatRows.map((row, idx) => {
        const isRowSelected = idx === selectedIndex;
        // Official pq: skip bg when selection came from mouse hover (jH === index).
        const showSelectionBg = isRowSelected && mouseSelectedIndex !== idx;
        if (row.kind === 'header') {
          const label = getAgentViewGroupHeaderLabel(row.group);
          const isFirst = idx === 0;
          const isFolded = foldedGroups.has(row.group);
          const count = groupSessionCount(row.group);
          const stateDesc =
            (row.group === 'blocked' || row.group === 'working' || row.group === 'done' || row.group === 'review') &&
            !isFolded &&
            count > 0
              ? FLEET_STATE_GROUP_DESCRIPTIONS[row.group as Exclude<FleetStateGroup, 'pinned'>]
              : '';
          // marginTop only between groups (skip if previous row was same group's job — headers always start group)
          return (
            <Box
              key={`h:${row.group}`}
              ref={isRowSelected ? focusedRowRef : undefined}
              flexDirection="column"
              marginTop={isFirst ? 0 : 1}
            >
              <Box
                backgroundColor={showSelectionBg ? 'userMessageBackground' : undefined}
                onMouseEnter={() => {
                  selectRowByMouse(idx);
                }}
                onClick={() => {
                  selectRowByMouse(idx);
                  if (row.group === 'earlier' && !earlierExpanded) {
                    setEarlierExpanded(true);
                    setFoldedGroups(s => {
                      const n = new Set(s);
                      n.delete('earlier');
                      return n;
                    });
                    return;
                  }
                  setFoldedGroups(s => {
                    const n = new Set(s);
                    if (n.has(row.group)) n.delete(row.group);
                    else n.add(row.group);
                    return n;
                  });
                }}
              >
                <Text
                  bold={isRowSelected}
                  dimColor={!isRowSelected}
                  color={
                    row.group === 'blocked'
                      ? ('warning' as never)
                      : row.group === 'review'
                        ? ('success' as never)
                        : row.group === 'done' &&
                            done.some(s => deriveActivity(s, fleetPrStatuses.prStatuses) === 'failure')
                          ? ('error' as never)
                          : undefined
                  }
                >
                  {label}
                  {isFolded ? ` ${count}` : ''}
                  {row.group === 'done' && isFleetPastSessionsEnabled() && count === 0
                    ? ' · looking for past sessions…'
                    : ''}
                  {ungroupConfirmSessionId === `group:${row.group.slice(6)}` && row.group.startsWith('group:') ? (
                    <Text color="warning"> · ctrl+x again to ungroup</Text>
                  ) : (
                    ''
                  )}
                </Text>
              </Box>
              {!!stateDesc && groupMode === 'state' && (
                <Text dimColor wrap={'truncate' as never}>
                  {stateDesc}
                </Text>
              )}
            </Box>
          );
        }
        if (row.kind === 'newsession') {
          return (
            <Box key="newsession" flexDirection="column">
              <Box
                ref={isRowSelected ? focusedRowRef : undefined}
                backgroundColor={showSelectionBg ? 'userMessageBackground' : undefined}
                onMouseEnter={() => {
                  selectRowByMouse(idx);
                }}
                onClick={() => {
                  selectRowByMouse(idx);
                  // Gold `mf(Ke.origin)` @192210383 — spawn, do not attach older.
                  void openNewSessionRow(fleetNewSessionRowOrigin(row, getCwd()));
                }}
              >
                <Text color={'suggestion' as never} aria-label={isRowSelected ? 'selected, new session:' : undefined}>
                  {isRowSelected ? '\u276F' : ' '}
                  {'+  '}
                  <Text underline={isRowSelected}>new session</Text>
                </Text>
                {newSessionOpening && (
                  <Text dimColor wrap={'truncate' as never}>
                    {'  opening… · esc to cancel'}
                  </Text>
                )}
              </Box>
              {overlaidLoadLanded && !error && !flatRows.some(r => r.kind === 'job') && (
                <AgentViewEmptyState hasCredentials={hasCredentials} />
              )}
            </Box>
          );
        }
        if (row.kind === 'fold') {
          return (
            <Box
              key={`fold:${row.group}`}
              ref={isRowSelected ? focusedRowRef : undefined}
              paddingLeft={2}
              backgroundColor={showSelectionBg ? 'userMessageBackground' : undefined}
              onMouseEnter={() => {
                selectRowByMouse(idx);
              }}
              onClick={() => {
                selectRowByMouse(idx);
                if (row.group === 'earlier') {
                  setEarlierExpanded(true);
                  setFoldedGroups(s => {
                    const n = new Set(s);
                    n.delete('earlier');
                    return n;
                  });
                } else {
                  setDoneCapExpanded(true);
                }
              }}
            >
              <Text dimColor={!isRowSelected} bold={isRowSelected}>
                {'\u2026'} {row.hidden} more
              </Text>
            </Box>
          );
        }
        const session = row.kind === 'job' || row.kind === 'earlier' ? row.session : undefined;
        if (!session) return null;
        const isGroupEditingRow = viewMode === 'group' && isRowSelected;
        const trimmedGroupDraft = groupValue.trim();
        const isReservedGroup = trimmedGroupDraft !== '' && RESERVED_GROUP_NAMES.has(trimmedGroupDraft.toLowerCase());
        const isNewGroup =
          !groupPristine &&
          trimmedGroupDraft !== '' &&
          !isReservedGroup &&
          !existingGroupNames.has(trimmedGroupDraft) &&
          groupPickIdx < 0;
        const isUngroupEdit = !groupPristine && trimmedGroupDraft === '' && groupPickIdx < 0 && Boolean(session.group);
        const addToTarget = groupPristine
          ? undefined
          : groupPickIdx >= 0
            ? matchingGroupSuggestions[groupPickIdx]
            : existingGroupNames.has(trimmedGroupDraft) && trimmedGroupDraft !== (session.group ?? '')
              ? trimmedGroupDraft
              : undefined;
        const groupDropdownWinStart = Math.max(0, Math.min(groupPickIdx - 1, matchingGroupSuggestions.length - 4));
        const groupDropdownSlice = matchingGroupSuggestions.slice(groupDropdownWinStart, groupDropdownWinStart + 4);
        const groupDropdownMore = matchingGroupSuggestions.length - groupDropdownWinStart - groupDropdownSlice.length;

        return (
          <React.Fragment key={`${session.sessionId}-${session.pid}`}>
            <SessionRow
              session={session}
              rowRef={isRowSelected ? focusedRowRef : undefined}
              isSelected={isRowSelected}
              isOrigin={isOriginSession(session)}
              showSelectionBg={showSelectionBg}
              isRenaming={false}
              inlineRenaming={viewMode === 'rename' && isRowSelected}
              isDeletePending={deleteConfirmSessionId === session.sessionId}
              isJustKilled={justKilledSessionId === session.sessionId}
              isUngroupPending={ungroupConfirmSessionId === session.sessionId}
              heldInTerminal={
                terminalHolderOf(
                  {
                    backend: session.backend,
                    sessionId: session.sessionId,
                    resumeSessionId: session.resumeSessionId,
                  },
                  terminalHolders,
                ) !== undefined
              }
              logTail={logTails[session.short ?? '']}
              deleteRefused={deleteRefusals.get(session.short ?? '')}
              loopKickCount={loopJobIds.has(session.short ?? '') ? loopKicks.get(session.sessionId)?.count : undefined}
              loopNextAt={loopJobIds.has(session.short ?? '') ? loopKicks.get(session.sessionId)?.nextAt : undefined}
              liveStatus={fleetLiveStatus(
                {
                  id: session.short ?? '',
                  state: {
                    state: session.daemonState,
                    tempo: session.tempo,
                    sessionId: session.sessionId,
                    resumeSessionId: session.resumeSessionId,
                    template: session.template,
                    respawnFlags: session.respawnFlags,
                    backend: session.backend,
                  },
                },
                {
                  statuses,
                  holders: terminalHolders,
                  pendings,
                  heldInTerminal:
                    terminalHolderOf(
                      {
                        backend: session.backend,
                        sessionId: session.sessionId,
                        resumeSessionId: session.resumeSessionId,
                      },
                      terminalHolders,
                    ) !== undefined,
                },
              )}
              renameValue={renameValue}
              renameCursor={renameCursor}
              groupEditing={
                isGroupEditingRow
                  ? {
                      draft: groupValue,
                      cursor: groupCursor,
                      selected: groupPristine,
                      reserved: !groupPristine && isReservedGroup,
                      isNew: isNewGroup,
                      ungroup: isUngroupEdit,
                      addTo: addToTarget,
                    }
                  : undefined
              }
              cols={cols}
              termWidth={termWidth}
              onSelect={() => {
                selectRowByMouse(idx);
              }}
              onOpen={() => {
                const short = session.short ?? session.sessionId?.slice(0, 8) ?? '';
                void checkAndAttach(short, session, onAction, setError);
              }}
            />
            {isGroupEditingRow && groupSuggestionsOpen && (
              <Box ref={groupSuggestionsRef} flexDirection="column" paddingLeft={cols.label + 4 + 7 - 2}>
                {groupDropdownWinStart > 0 && (
                  <Text dimColor>
                    {'  … '}
                    {groupDropdownWinStart} above
                  </Text>
                )}
                {groupDropdownSlice.map((g, gIdx) => {
                  const picked = groupDropdownWinStart + gIdx === groupPickIdx;
                  return (
                    <Text key={g} color={picked ? 'suggestion' : undefined} dimColor={!picked} wrap="truncate">
                      {picked ? figures.pointer : ' '} {g}
                    </Text>
                  );
                })}
                {groupDropdownMore > 0 && (
                  <Text dimColor>
                    {'  … '}
                    {groupDropdownMore} more
                  </Text>
                )}
              </Box>
            )}
          </React.Fragment>
        );
      })}
      {filteredCount === 0 && !!dispatchInput && queryIsFilter && (simpleView || earlierSessionsCount === 0) && (
        <Box paddingLeft={2}>
          <Text dimColor>no sessions match</Text>
        </Box>
      )}
    </Box>
  );
}

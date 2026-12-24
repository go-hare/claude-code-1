import { feature } from 'bun:bundle';
import type * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type AppState, useAppState } from 'src/state/AppState.js';
import type { FooterItem } from 'src/state/AppStateStore.js';
import { isBridgeEnabled } from '../../../bridge/bridgeEnabled.js';
import { useKeybindings } from '../../../keybindings/useKeybinding.js';
import { enterTeammateView, exitTeammateView, stopOrDismissAgent } from '../../../state/teammateViewHelpers.js';
import type { InProcessTeammateTaskState } from '../../../tasks/InProcessTeammateTask/types.js';
import { isPanelAgentTask } from '../../../tasks/LocalAgentTask/LocalAgentTask.js';
import { isWebFetchLocalAgentTask } from '../../../utils/webFetchAgentHelpers.js';
import { isBackgroundTask } from '../../../tasks/types.js';
import { isAgentSwarmsEnabled } from '../../../utils/agentSwarmsEnabled.js';
import { count } from '../../../utils/array.js';
import { isFullscreenEnvEnabled } from '../../../utils/fullscreen.js';
import {
  isIdleSummaryRow,
  remapPanelSelectionIndex,
  wouldCollapseIdlePanelRows,
} from '../../../utils/panelIdleSummary.js';
import { isInProcessEnabled } from '../../../utils/swarm/backends/registry.js';
import type { TeamSummary } from '../../../utils/teamDiscovery.js';
import { getPanelListItems, getPanelVisibleAgentTasks, useCoordinatorTaskCount } from '../../CoordinatorAgentStatus.js';
import { shouldHideTasksFooter } from '../../tasks/taskStatusUtils.js';
import type { PromptSetAppState, PromptSubmitFn } from './types.js';

const EMPTY_TASK_DECORATIONS: Record<string, { content: string }> = {};

type PromptFooterKeybindings = {
  handlers: Record<string, () => void | false | Promise<void>>;
  isActive: boolean;
};

type UsePromptFooterNavParams = {
  columns: number;
  tasks: AppState['tasks'];
  teamContext: AppState['teamContext'];
  viewingAgentTaskId: string | undefined;
  viewSelectionMode: AppState['viewSelectionMode'];
  showSpinnerTree: boolean;
  buddyEnabled: boolean;
  companionFooterVisible: boolean;
  briefOwnsGap: boolean;
  inProcessTeammates: InProcessTeammateTaskState[];
  isTeammateMode: boolean;
  helpOpen: boolean;
  suggestions: readonly unknown[];
  isPasting: boolean;
  isModalOverlayActive: boolean;
  input: string;
  cursorOffset: number;
  setCursorOffset: (offset: number) => void;
  onChange: (value: string) => void;
  onSubmit: PromptSubmitFn;
  setAppState: PromptSetAppState;
  setShowBashesDialog: (show: string | boolean) => void;
  setShowTeamsDialog: React.Dispatch<React.SetStateAction<boolean>>;
  setShowBridgeDialog: React.Dispatch<React.SetStateAction<boolean>>;
  footerItemsRef: React.MutableRefObject<FooterItem[]>;
};

export function usePromptFooterNav({
  columns,
  tasks,
  teamContext,
  viewingAgentTaskId,
  viewSelectionMode,
  showSpinnerTree,
  buddyEnabled,
  companionFooterVisible,
  briefOwnsGap,
  inProcessTeammates,
  isTeammateMode,
  helpOpen,
  suggestions,
  isPasting,
  isModalOverlayActive,
  input,
  cursorOffset,
  setCursorOffset,
  onChange,
  onSubmit,
  setAppState,
  setShowBashesDialog,
  setShowTeamsDialog,
  setShowBridgeDialog,
  footerItemsRef,
}: UsePromptFooterNavParams): {
  cachedTeams: TeamSummary[];
  teammateFooterIndex: number;
  footerItemSelected: FooterItem | null;
  selectFooterItem: (item: FooterItem | null) => void;
  tasksSelected: boolean;
  tmuxSelected: boolean;
  teamsSelected: boolean;
  bridgeSelected: boolean;
  footerKeybindings: PromptFooterKeybindings;
} {
  const replBridgeConnected = useAppState(s => s.replBridgeConnected);
  const replBridgeExplicit = useAppState(s => s.replBridgeExplicit);
  const replBridgeReconnecting = useAppState(s => s.replBridgeReconnecting);
  const replBridgeOutboundOnly = useAppState(s => s.replBridgeOutboundOnly);
  const replBridgeError = useAppState(s => s.replBridgeError);
  // densable QVe `ds = !Me && Os && Es >= LYt && ok()` — fullscreen renders `/rc`
  // in CondensedLogo instead of the footer, so bridge is only a footer stop in
  // non-fullscreen when columns >= 60 and S1t holds.
  const bridgeFooterVisible = feature('BRIDGE_MODE')
    ? !isFullscreenEnvEnabled() &&
      columns >= 60 &&
      !replBridgeOutboundOnly &&
      isBridgeEnabled() &&
      (replBridgeError !== undefined || (replBridgeConnected && (replBridgeExplicit || replBridgeReconnecting)))
    : false;
  // Tmux pill (ant-only) — visible when there's an active tungsten session
  const hasTungstenSession = useAppState(s => process.env.USER_TYPE === 'ant' && s.tungstenActiveSession !== undefined);
  const tmuxFooterVisible = process.env.USER_TYPE === 'ant' && hasTungstenSession;
  // WebBrowser pill — visible when a browser is open
  const bagelFooterVisible = useAppState(_s => false);

  const [teammateFooterIndex, setTeammateFooterIndex] = useState(0);
  // -1 sentinel: tasks pill is selected but no specific agent row is selected yet.
  // First ↓ selects the pill, second ↓ moves to row 0. Prevents double-select
  // of pill + row when both bg tasks (pill) and forked agents (rows) are visible.
  const coordinatorTaskIndex = useAppState(s => s.coordinatorTaskIndex);
  const taskDecorations = useAppState(s => s.taskDecorations ?? EMPTY_TASK_DECORATIONS);
  const idleTeammatesExpanded = useAppState(s => s.idleTeammatesExpanded ?? false);
  const setCoordinatorTaskIndex = useCallback(
    (v: number | ((prev: number) => number)) =>
      setAppState(prev => {
        const next = typeof v === 'function' ? v(prev.coordinatorTaskIndex) : v;
        if (next === prev.coordinatorTaskIndex) return prev;
        return { ...prev, coordinatorTaskIndex: next };
      }),
    [setAppState],
  );
  const coordinatorTaskCount = useCoordinatorTaskCount();
  // densable G7 panel rows (decoration filter + optional idle_summary collapse).
  // Shared by Enter/x handlers so selection indices cannot drift from the panel.
  const panelListItems = useMemo(
    () =>
      getPanelListItems(tasks, taskDecorations, {
        idleTeammatesExpanded,
        viewingAgentTaskId,
      }),
    [tasks, taskDecorations, idleTeammatesExpanded, viewingAgentTaskId],
  );
  // The pill (BackgroundTaskStatus) only renders when non-local_agent bg tasks
  // exist. When only local_agent tasks are running (coordinator/fork mode), the
  // pill is absent, so the -1 sentinel would leave nothing visually selected.
  // In that case, skip -1 and treat 0 as the minimum selectable index.
  const hasBgTaskPill = useMemo(
    () =>
      Object.values(tasks).some(
        t =>
          isBackgroundTask(t) &&
          !isWebFetchLocalAgentTask(t) &&
          !(process.env.USER_TYPE === 'ant' && isPanelAgentTask(t)),
      ),
    [tasks],
  );
  const minCoordinatorIndex = hasBgTaskPill ? -1 : 0;
  // densable qo/hrf: when panel row ids change (collapse/expand/evict), remap
  // the selection onto a still-present predecessor rather than only clamping.
  const panelListIds = useMemo(() => panelListItems.map(r => r.id), [panelListItems]);
  const panelListIdsRef = useRef(panelListIds);
  useEffect(() => {
    const prevIds = panelListIdsRef.current;
    panelListIdsRef.current = panelListIds;
    if (prevIds === panelListIds) return;
    if (coordinatorTaskIndex < 1) {
      if (coordinatorTaskIndex < minCoordinatorIndex) {
        setCoordinatorTaskIndex(minCoordinatorIndex);
      }
      return;
    }
    const remapped = remapPanelSelectionIndex(coordinatorTaskIndex, prevIds, panelListIds);
    if (remapped !== coordinatorTaskIndex) {
      setCoordinatorTaskIndex(Math.max(minCoordinatorIndex, remapped));
      return;
    }
    if (coordinatorTaskIndex >= coordinatorTaskCount) {
      setCoordinatorTaskIndex(Math.max(minCoordinatorIndex, coordinatorTaskCount - 1));
    }
  }, [panelListIds, coordinatorTaskCount, coordinatorTaskIndex, minCoordinatorIndex, setCoordinatorTaskIndex]);

  // Derive team info from teamContext (no filesystem I/O needed)
  // A session can only lead one team at a time
  const cachedTeams: TeamSummary[] = useMemo(() => {
    if (!isAgentSwarmsEnabled()) return [];
    // In-process mode uses Shift+Down/Up navigation instead of footer menu
    if (isInProcessEnabled()) return [];
    if (!teamContext) {
      return [];
    }
    const teammateCount = count(Object.values(teamContext.teammates), t => t.name !== 'team-lead');
    return [
      {
        name: teamContext.teamName,
        memberCount: teammateCount,
        runningCount: 0,
        idleCount: 0,
      },
    ];
  }, [teamContext]);

  // ─── Footer pill navigation ─────────────────────────────────────────────
  // Which pills render below the input box. Order here IS the nav order
  // (down/right = forward, up/left = back). Selection lives in AppState so
  // pills rendered outside PromptInput (CompanionSprite) can read focus.
  const runningTaskCount = useMemo(() => count(Object.values(tasks), t => t.status === 'running'), [tasks]);
  // Panel shows retained-completed agents too (getVisibleAgentTasks), so the
  // pill must stay navigable whenever the panel has rows — not just when
  // something is running.
  const tasksFooterVisible =
    (runningTaskCount > 0 || coordinatorTaskCount > 0) && !shouldHideTasksFooter(tasks, showSpinnerTree);
  const teamsFooterVisible = cachedTeams.length > 0;
  const rawFooterSelection = useAppState(s => s.footerSelection);

  const selectFooterItem = useCallback(
    (item: FooterItem | null): void => {
      // densable: leaving tasks collapses idle_summary.
      setAppState(prev => {
        if (prev.footerSelection === item) return prev;
        const next = { ...prev, footerSelection: item };
        if (prev.footerSelection === 'tasks') {
          next.idleTeammatesExpanded = false;
        }
        return next;
      });
      if (item === 'tasks') {
        setTeammateFooterIndex(0);
        setCoordinatorTaskIndex(minCoordinatorIndex);
      }
    },
    [setAppState, setCoordinatorTaskIndex, minCoordinatorIndex],
  );

  const isFooterHiddenByOverlay = helpOpen || suggestions.length > 0 || isPasting;

  const footerItems = useMemo(
    () =>
      isFooterHiddenByOverlay
        ? ([] as FooterItem[])
        : ([
            tasksFooterVisible && 'tasks',
            tmuxFooterVisible && 'tmux',
            bagelFooterVisible && 'bagel',
            teamsFooterVisible && 'teams',
            bridgeFooterVisible && 'bridge',
            companionFooterVisible && 'companion',
          ].filter(Boolean) as FooterItem[]),
    [
      isFooterHiddenByOverlay,
      tasksFooterVisible,
      tmuxFooterVisible,
      bagelFooterVisible,
      teamsFooterVisible,
      bridgeFooterVisible,
      companionFooterVisible,
    ],
  );
  footerItemsRef.current = footerItems;

  const footerItemSelected = rawFooterSelection && footerItems.includes(rawFooterSelection) ? rawFooterSelection : null;

  useEffect(() => {
    if (rawFooterSelection && !footerItemSelected) {
      // densable XDa — collapse idle_summary when selection is invalidated
      setAppState(prev =>
        prev.footerSelection === null
          ? prev
          : {
              ...prev,
              footerSelection: null,
              idleTeammatesExpanded: false,
            },
      );
    }
  }, [rawFooterSelection, footerItemSelected, setAppState]);

  const tasksSelected = footerItemSelected === 'tasks';
  const tmuxSelected = footerItemSelected === 'tmux';
  const teamsSelected = footerItemSelected === 'teams';
  const bridgeSelected = footerItemSelected === 'bridge';

  // delta: +1 = down/right, -1 = up/left. Returns true if nav happened
  // (including deselecting at the start), false if at a boundary.
  function navigateFooter(delta: 1 | -1, exitAtStart = false): boolean {
    const idx = footerItemSelected ? footerItems.indexOf(footerItemSelected) : -1;
    const next = footerItems[idx + delta];
    if (next) {
      selectFooterItem(next);
      // densable rh: entering from below (delta < 0, not brief) lands on the last row.
      const fromBelow = (feature('KAIROS') || feature('KAIROS_BRIEF')) && briefOwnsGap ? false : delta < 0;
      if (fromBelow && next === 'tasks' && coordinatorTaskCount > 0) {
        setCoordinatorTaskIndex(coordinatorTaskCount - 1);
      }
      return true;
    }
    if (delta < 0 && exitAtStart) {
      selectFooterItem(null);
      return true;
    }
    return false;
  }

  // Footer indicator navigation keybindings. ↑/↓ live here (not in
  // handleHistoryUp/Down) because TextInput focus=false when a pill is
  // selected — its useInput is inactive, so this is the only path.
  // Registered separately via usePromptFooterKeybindings() AFTER Chat/Help/Global
  // and BEFORE raw useInput so Ink listener precedence strictly matches HEAD.
  const footerKeybindings: PromptFooterKeybindings = {
    handlers: {
      'footer:up': () => {
        // densable pg: brief (Ma) deselects before task-row scrolling.
        if ((feature('KAIROS') || feature('KAIROS_BRIEF')) && briefOwnsGap) {
          selectFooterItem(null);
          return;
        }
        // ↑ scrolls within the coordinator task list before leaving the pill
        if (tasksSelected && coordinatorTaskCount > 0 && coordinatorTaskIndex > minCoordinatorIndex) {
          setCoordinatorTaskIndex(prev => prev - 1);
          return;
        }
        navigateFooter(-1, true);
      },
      'footer:down': () => {
        // densable Sh: brief moves onto the task list at the first row.
        if ((feature('KAIROS') || feature('KAIROS_BRIEF')) && briefOwnsGap) {
          if (coordinatorTaskCount > 0 && footerItems.includes('tasks')) {
            selectFooterItem('tasks');
            setCoordinatorTaskIndex(0);
            return;
          }
          navigateFooter(1);
          return;
        }
        // Last task row moves to the next pill. It does not stay or open bash.
        if (tasksSelected && coordinatorTaskCount > 0) {
          if (coordinatorTaskIndex < coordinatorTaskCount - 1) {
            setCoordinatorTaskIndex(prev => prev + 1);
            return;
          }
          navigateFooter(1);
          return;
        }
        // Zero task rows: bash only when there is no next pill.
        if (tasksSelected) {
          if (!navigateFooter(1) && !isTeammateMode) {
            setShowBashesDialog(true);
            selectFooterItem(null);
          }
          return;
        }
        navigateFooter(1);
      },
      'footer:next': () => {
        // Teammate mode: ←/→ cycles within the team member list
        if (tasksSelected && isTeammateMode) {
          const totalAgents = 1 + inProcessTeammates.length;
          setTeammateFooterIndex(prev => (prev + 1) % totalAgents);
          return;
        }
        navigateFooter(1);
      },
      'footer:previous': () => {
        if (tasksSelected && isTeammateMode) {
          const totalAgents = 1 + inProcessTeammates.length;
          setTeammateFooterIndex(prev => (prev - 1 + totalAgents) % totalAgents);
          return;
        }
        navigateFooter(-1);
      },
      'footer:openSelected': () => {
        // selecting-agent Enter is owned by useBackgroundTaskNavigation.
        // Return false so this Footer handler does not swallow the key.
        if (viewSelectionMode === 'selecting-agent') {
          return false;
        }
        // densable footer:openSelected — Enter opens the selected pill.
        // A draft does not submit from here. Paste clears footerSelection
        // in insertTextAtCursor, so a just-pasted image is not stuck behind
        // the pill.
        switch (footerItemSelected) {
          case 'companion':
            if (buddyEnabled) {
              selectFooterItem(null);
              void onSubmit('/buddy');
            }
            break;
          case 'tasks': {
            // densable footer:openSelected tasks — panel ↑↓ is coordinatorTaskIndex
            // (Main at 0, rows at i+1). In-process teammates still draw that
            // panel; teammateFooterIndex is the pill ←/→ cursor and must not
            // steal Enter when the panel has a highlighted row.
            const selectedRow = coordinatorTaskIndex >= 1 ? panelListItems[coordinatorTaskIndex - 1] : undefined;
            if (selectedRow && isIdleSummaryRow(selectedRow)) {
              const expandedRows = getPanelListItems(tasks, taskDecorations, {
                idleTeammatesExpanded: true,
                viewingAgentTaskId,
              });
              const firstCollapsed = selectedRow.taskIds[0];
              const landAt = firstCollapsed ? expandedRows.findIndex(r => r.id === firstCollapsed) : -1;
              panelListIdsRef.current = expandedRows.map(r => r.id);
              setAppState(prev => ({
                ...prev,
                idleTeammatesExpanded: true,
                coordinatorTaskIndex: landAt >= 0 ? landAt + 1 : prev.coordinatorTaskIndex,
              }));
            } else if (selectedRow) {
              enterTeammateView(selectedRow.id, setAppState);
            } else if (coordinatorTaskIndex === 0 && coordinatorTaskCount > 0) {
              exitTeammateView(setAppState);
            } else if (isTeammateMode) {
              if (teammateFooterIndex === 0) {
                exitTeammateView(setAppState);
              } else {
                const teammate = inProcessTeammates[teammateFooterIndex - 1];
                if (teammate) enterTeammateView(teammate.id, setAppState);
              }
            } else {
              setShowBashesDialog(true);
              selectFooterItem(null);
            }
            break;
          }
          case 'tmux':
            if (process.env.USER_TYPE === 'ant') {
              setAppState(prev =>
                prev.tungstenPanelAutoHidden
                  ? { ...prev, tungstenPanelAutoHidden: false }
                  : {
                      ...prev,
                      tungstenPanelVisible: !(prev.tungstenPanelVisible ?? true),
                    },
              );
            }
            break;
          case 'bagel':
            break;
          case 'teams':
            setShowTeamsDialog(true);
            selectFooterItem(null);
            break;
          case 'bridge':
            setShowBridgeDialog(true);
            selectFooterItem(null);
            break;
        }
      },
      'footer:clearSelection': () => {
        // densable: if tasks selected and idle expanded, collapse first (keep
        // selection when mqo says collapse would still apply).
        if (tasksSelected && idleTeammatesExpanded) {
          const expandedRows = getPanelVisibleAgentTasks(tasks, taskDecorations);
          setAppState(prev => (!prev.idleTeammatesExpanded ? prev : { ...prev, idleTeammatesExpanded: false }));
          if (wouldCollapseIdlePanelRows(expandedRows, viewingAgentTaskId)) {
            return;
          }
        }
        selectFooterItem(null);
      },
      'footer:close': () => {
        if (tasksSelected && coordinatorTaskIndex >= 1) {
          const row = panelListItems[coordinatorTaskIndex - 1];
          if (!row) return false;
          // densable: idle_summary is not dismissable via x
          if (isIdleSummaryRow(row)) return;
          // When the selected row IS the viewed agent, 'x' types into the
          // steering input. Any other row — dismiss it.
          if (viewSelectionMode === 'viewing-agent' && row.id === viewingAgentTaskId) {
            onChange(input.slice(0, cursorOffset) + 'x' + input.slice(cursorOffset));
            setCursorOffset(cursorOffset + 1);
            return;
          }
          stopOrDismissAgent(row.id, setAppState);
          if (row.status !== 'running') {
            setCoordinatorTaskIndex(i => Math.max(minCoordinatorIndex, i - 1));
          }
          return;
        }
        // Not handled — let 'x' fall through to type-to-exit
        return false;
      },
    },
    isActive: !!footerItemSelected && !isModalOverlayActive,
  };

  return {
    cachedTeams,
    teammateFooterIndex,
    footerItemSelected,
    selectFooterItem,
    tasksSelected,
    tmuxSelected,
    teamsSelected,
    bridgeSelected,
    footerKeybindings,
  };
}

export function usePromptFooterKeybindings(bindings: PromptFooterKeybindings): void {
  useKeybindings(bindings.handlers, {
    context: 'Footer',
    isActive: bindings.isActive,
  });
}

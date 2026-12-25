import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { feature } from 'bun:bundle';
import {
  AlternateScreen,
  Box,
  ScrollBox,
  stringWidth,
  supportsExtendedKeys,
  useSelection,
  type DOMElement,
  type ScrollBoxHandle,
} from '@anthropic/ink';
import type { SessionEntry } from '../../cli/bg/engine.js';
import type { SuggestionItem } from '../../components/PromptInput/PromptInputFooterSuggestions.js';
import { createSelectionClearKeyDownCapture } from '../../components/ScrollKeybindingHandler.js';
import { listAllJobs } from '../../daemon/jobState.js';
import { FLEET_FORCE_RESTART_MSG } from '../../daemon/transcriptProbe.js';
import { listRoutines, type RoutineInfo } from '../../jobs/routines.js';
import { listTemplates, type TemplateInfo } from '../../jobs/templates.js';
import type { Command } from '../../types/command.js';
import type { VimMode } from '../../types/textInputTypes.js';
import { getAuthTokenSource, isEnterpriseAdminConsoleSignIn } from '../../utils/auth.js';
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js';
import { getCwd } from '../../utils/cwd.js';
import { getMainLoopModel, renderModelName } from '../../utils/model/model.js';
import { isFleetSimpleViewEnabled } from '../../utils/residualUiEnvGates.js';
import { isScreenReaderModeEnabled } from '../../utils/screenReaderGate.js';
import { getInitialSettings } from '../../utils/settings/settings.js';
import { generateCommandSuggestions } from '../../utils/suggestions/commandSuggestions.js';
import { truncatePathMiddle } from '../../utils/truncate.js';
import { fleetLiveStatus, fleetRpMerge, fleetSimpleWantsRemote, isFleetPeersWanted } from '../fleetView/fhFields.js';
import {
  buildCwdBasenameMap,
  buildFleetComposerSuggestions,
  buildFleetFooterHints,
  buildSimpleModeFlatRows,
  canFleetDispatchAndOpen,
  computeFleetColumnWidths,
  deriveBand,
  deriveStatsBand,
  FLEET_DELETE_ARM_MS,
  FLEET_EXIT_ARM_MS,
  fleetDeleteActionForBackend,
  fleetDoneFoldAt,
  fleetHomeIdx,
  fleetSuggestionDisplayText,
  isFleetComposerActive,
  isOriginSessionId,
  jobLabel,
  migrateAgentLastUsedFromJobs,
  parseDispatch,
  partitionArchivedSessions,
  terminalHolderOf,
  type FleetFlatRow,
  type FleetImagePaste,
} from '../fleetView/helpers.js';
import { resolveFleetCanonicalLauncherCwd } from '../fleetView/launcherDraft.js';
import {
  useFleetComposerDraftPersistence,
  type FleetComposerDraftRestore,
} from '../fleetView/useFleetComposerDraftPersistence.js';
import {
  AgentViewBottomComposer,
  AgentViewHeader,
  AgentViewResumePicker,
  AgentViewSettingPicker,
} from './AgentViewOverlays.js';
import { AgentViewSessionList } from './AgentViewSessionList.js';
import { FleetPeekPanel } from './FleetPeekPanel.js';
import {
  buildAgentViewFlatRows,
  buildCustomGroups,
  buildCwdGroups,
  buildFleetSessionExtraArgs,
  computeAgentViewHeaderBudget,
  computeSimpleWorkingCount,
  consumeAgentViewRelaunchMarker,
  EMPTY_REMOTE_JOBS,
  filterAgentViewSessions,
  findNonHeaderRowIndex,
  getAgentViewSessionState,
  resolvePinnedReplySession,
  shouldAnimateAgentViewVoiceCursor,
} from './helpers.js';
import { AgentsSelectionChrome } from './SessionRow.js';
import type {
  AgentViewAppProps,
  FocusArea,
  GroupMode,
  ResumePickerState,
  SettingPickerState,
  ViewMode,
} from './types.js';
import { useAgentViewActions } from './useAgentViewActions.js';
import { useAgentViewData } from './useAgentViewData.js';
import { useAgentViewInput } from './useAgentViewInput.js';
import { useAgentViewKeybindings } from './useAgentViewKeybindings.js';

// Conditional voice import (dead code eliminated when VOICE_MODE is off)
/* eslint-disable @typescript-eslint/no-require-imports */
const voiceModule: { useVoice: typeof import('../../hooks/useVoice.js').useVoice } | null = feature('VOICE_MODE')
  ? require('../../hooks/useVoice.js')
  : null;
/* eslint-enable @typescript-eslint/no-require-imports */

const EMPTY_EXTRA_ARGS: string[] = [];

export function AgentViewApp({
  enteredViaLeftArrow,
  dispatchExtraArgs = EMPTY_EXTRA_ARGS,
  dispatchDefaults,
  cwdFilter,
  currentSessionId,
  restoreSessionId,
  initialError,
  onAction,
}: AgentViewAppProps): React.ReactElement {
  const initialRelaunchChoices = useMemo(() => consumeAgentViewRelaunchMarker().choices, []);
  const [sessionModel, setSessionModel] = useState<string | undefined>(initialRelaunchChoices.model);
  const [sessionEffort, setSessionEffort] = useState<string | undefined>(initialRelaunchChoices.effort);
  const [sessionFastMode, setSessionFastMode] = useState<boolean | undefined>(initialRelaunchChoices.fastMode);
  // densable cVe(defaults) + restricted passthrough + interactive /model /effort /fast overrides for every up/spawn path.
  const {
    effectiveDefaults: effectiveDispatchDefaults,
    relaunchExtraArgs: fleetRelaunchExtraArgs,
    spawnExtraArgs: fleetSpawnExtraArgs,
  } = useMemo(
    () =>
      buildFleetSessionExtraArgs({
        dispatchDefaults,
        dispatchExtraArgs,
        sessionModel,
        sessionEffort,
        sessionFastMode,
      }),
    [dispatchDefaults, dispatchExtraArgs, sessionModel, sessionEffort, sessionFastMode],
  );

  const scrollRef = useRef<ScrollBoxHandle>(null);
  const focusedRowRef = useRef<DOMElement>(null);
  const groupSuggestionsRef = useRef<DOMElement>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  /**
   * Official jH/KH: index last focused via mouse. When selectedIndex === jH,
   * selection background is suppressed (hover focus without fill). Keyboard
   * nav clears jH so bg paints again.
   */
  const [mouseSelectedIndex, setMouseSelectedIndex] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(initialError ?? null);
  /** densable setHint — fleetHostCall setInfo (not error). */
  const [info, setInfo] = useState<string | null>(null);
  // densable: when remounted with tYo, keep force arm for next enter on same short
  useEffect(() => {
    if (initialError === FLEET_FORCE_RESTART_MSG && getAgentViewSessionState().forceFreshNextShort) {
      // already armed by attachToPtySession
    }
  }, [initialError]);

  const [dispatchInput, setDispatchInput] = useState('');
  const [cursorOffset, setCursorOffset] = useState(0);
  const cursorOffsetRef = useRef(0);
  cursorOffsetRef.current = cursorOffset;
  // Official 2.1.323 (#2129): double-Esc clears typed prompt into a kill buffer
  // so accidental Esc doesn't lose a prompt, and ctrl+y restores it.
  const killedDraftRef = useRef<string | null>(null);
  const escClearHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (escClearHintTimerRef.current) {
        clearTimeout(escClearHintTimerRef.current);
        escClearHintTimerRef.current = null;
      }
    };
  }, []);

  /** densable /resume past-session overlay (Tt). */
  const [resumePicker, setResumePicker] = useState<ResumePickerState | null>(null);
  /** Official Ld / yp — prompt vs bash (`!`) composer mode. */
  const [dispatchMode, setDispatchMode] = useState<'prompt' | 'bash'>('prompt');
  /** Official JIy `vimMode:d` — undefined when vim is off (Esc still clears). */
  const [vimMode, setVimMode] = useState<VimMode>('INSERT');
  const dispatchVimSetModeRef = useRef<(mode: VimMode) => void>(() => {});
  /** Official paste map for `[Pasted text #N]` expand on submit. */
  const pastesRef = useRef<Record<number, string>>({});
  /** Official gOs image pastes — not in pastesRef (Eet would dump base64 into intent). */
  const imagePastesRef = useRef<Record<number, FleetImagePaste>>({});
  const pasteIdRef = useRef(1);
  const [focusArea, setFocusArea] = useState<FocusArea>('list');
  const [viewMode, setViewMode] = useState<ViewMode>('list');
  const [renameValue, setRenameValue] = useState('');
  const [renameCursor, setRenameCursor] = useState(0);
  const [groupValue, setGroupValue] = useState('');
  const [groupCursor, setGroupCursor] = useState(0);
  const [groupPristine, setGroupPristine] = useState(false);
  const [groupPickIdx, setGroupPickIdx] = useState(-1);
  const peekReplyDraftsRef = useRef<Record<string, string>>({});
  const [peekReplyInput, setPeekReplyInput] = useState('');
  const [peekReplyCursor, setPeekReplyCursor] = useState(0);
  const [peekMode, setPeekMode] = useState<'prompt' | 'bash'>('prompt');
  const [peekReplyError, setPeekReplyError] = useState<string | null>(null);
  const peekSendingRef = useRef(false);
  // Per-group fold state
  const [foldedGroups, setFoldedGroups] = useState<Set<string>>(() => new Set());
  const collapsedGroups = useMemo(() => [...foldedGroups], [foldedGroups]);
  const dispatchInputRef = useRef(dispatchInput);
  dispatchInputRef.current = dispatchInput;
  const dispatchModeRef = useRef(dispatchMode);
  dispatchModeRef.current = dispatchMode;
  const canonicalLauncherCwd = useMemo(() => resolveFleetCanonicalLauncherCwd(), []);
  const onRestoreComposerDraft = useCallback((draft: FleetComposerDraftRestore) => {
    if (dispatchInputRef.current.length === 0 && dispatchModeRef.current === 'prompt') {
      setDispatchInput(prev => (prev.length > 0 ? prev : draft.query));
      setCursorOffset(draft.query.length);
      setDispatchMode(draft.mode);
    }
    if (draft.collapsed.length > 0) {
      setFoldedGroups(prev => (prev.size > 0 ? prev : new Set(draft.collapsed)));
    }
  }, []);
  const draftSnapshot = useMemo(
    () => ({
      query: dispatchInput,
      mode: dispatchMode,
      collapsed: collapsedGroups,
    }),
    [dispatchInput, dispatchMode, collapsedGroups],
  );
  const handOverDraft = useFleetComposerDraftPersistence({
    canonicalLauncherCwd,
    snapshot: draftSnapshot,
    onRestore: onRestoreComposerDraft,
  });

  /** When true, show all completed rows (past doneCap fold). */
  const [doneCapExpanded, setDoneCapExpanded] = useState(false);
  /** Expand soft-archived "Earlier" section (official earlier load). */
  const [earlierExpanded, setEarlierExpanded] = useState(false);
  const [groupMode, setGroupMode] = useState<GroupMode>(() => {
    const m = getGlobalConfig().fleetViewGroupMode;
    return m === 'directory' || m === 'group' || m === 'state' ? m : 'state';
  });
  /** densable cr().agentLastUsed — ICy sort + UCy backfill. */
  const [agentLastUsed, setAgentLastUsed] = useState<Record<string, number>>(
    () => getGlobalConfig().agentLastUsed ?? {},
  );
  const [replyInput, setReplyInput] = useState('');
  /**
   * Official 2.1.354 (#47): pin the target session ID while the reply box
   * (`previewOpen` or `viewMode === 'reply'`) is open so list re-sorts keep
   * the box open and deliver replies to the original session.
   */
  const [pinnedReplySessionId, setPinnedReplySessionId] = useState<string | null>(null);
  const [deleteConfirmSessionId, setDeleteConfirmSessionId] = useState<string | null>(null);
  /**
   * Second Ctrl+X confirmation:
   * - sessionId → ungroup single job
   * - `group:<name>` → ungroup entire custom group header (official Lyt)
   */
  const [ungroupConfirmSessionId, setUngroupConfirmSessionId] = useState<string | null>(null);
  /**
   * densable cy.justKilled — first Ctrl+X on active/blocked ran stop; UI shows
   * "stopped · ctrl+x again to delete". Cleared with arm timeout / Esc / second X.
   */
  const [justKilledSessionId, setJustKilledSessionId] = useState<string | null>(null);
  /** densable bte — Esc cancelled arm; stop failure must not re-arm justKilled. */
  const escCancelledDeleteIdsRef = useRef(new Set<string>());
  /** densable Oc(() => cO(null), cy ? 2000 : null) */
  const deleteArmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** densable Pk.current — latest arm target id (sessionId / group: / *done*). */
  const deleteArmIdRef = useRef<string | null>(null);
  // densable Mt — only Ctrl+C double-press (CJ) arms exit; Esc is one-shot Tt.
  const [exitArmed, setExitArmed] = useState(false);
  const [exitArmedKind, setExitArmedKind] = useState<'Ctrl-C' | 'Ctrl-D'>('Ctrl-C');
  const exitArmedRef = useRef(false);
  const exitArmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  /** densable $Iy.previewOpen — space-on-empty peek; Esc closes first. */
  const [previewOpen, setPreviewOpen] = useState(false);
  const peekTapRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelPeekTap = useCallback(() => {
    if (peekTapRef.current === null) return;
    clearTimeout(peekTapRef.current);
    peekTapRef.current = null;
  }, []);
  const schedulePeekTap = useCallback(
    (arm: (cb: () => void) => ReturnType<typeof setTimeout>, run: () => void) => {
      cancelPeekTap();
      peekTapRef.current = arm(() => {
        peekTapRef.current = null;
        run();
      });
    },
    [cancelPeekTap],
  );

  // densable Tt — leave FleetView immediately (defined early: handleDispatch + useInput).
  const forceExit = useCallback(
    (opts?: { resumeHintRequested?: boolean }) => {
      if (exitArmTimerRef.current) {
        clearTimeout(exitArmTimerRef.current);
        exitArmTimerRef.current = null;
      }
      exitArmedRef.current = false;
      setExitArmed(false);
      if (onAction)
        onAction({
          type: 'done',
          resumeHintRequested: opts?.resumeHintRequested,
        });
      else process.exit(0);
    },
    [onAction],
  );

  /**
   * densable ur = CJ(Et, Tt): Ctrl+C only double-press exit.
   * Esc is cascade then one-shot Tt() — never arms Mt.
   */
  const handleCtrlCDoublePress = useCallback(
    (kind: 'Ctrl-C' | 'Ctrl-D' = 'Ctrl-C') => {
      if (exitArmedRef.current) {
        forceExit();
        return;
      }
      exitArmedRef.current = true;
      setExitArmedKind(kind);
      setExitArmed(true);
      if (exitArmTimerRef.current) clearTimeout(exitArmTimerRef.current);
      exitArmTimerRef.current = setTimeout(() => {
        exitArmedRef.current = false;
        setExitArmed(false);
        exitArmTimerRef.current = null;
      }, FLEET_EXIT_ARM_MS);
    },
    [forceExit],
  );

  /** densable cO(null) — clear delete/ungroup arm + justKilled. */
  const clearDeleteArm = useCallback(() => {
    if (deleteArmTimerRef.current) {
      clearTimeout(deleteArmTimerRef.current);
      deleteArmTimerRef.current = null;
    }
    deleteArmIdRef.current = null;
    setDeleteConfirmSessionId(null);
    setUngroupConfirmSessionId(null);
    setJustKilledSessionId(null);
  }, []);

  /**
   * densable cO(id, justKilled, …) — arm second Ctrl+X; auto-clear after 2000ms.
   * densable also clears bte for that id on arm.
   */
  const armDeleteConfirm = useCallback((sessionId: string, opts?: { justKilled?: boolean; ungroup?: boolean }) => {
    if (deleteArmTimerRef.current) {
      clearTimeout(deleteArmTimerRef.current);
      deleteArmTimerRef.current = null;
    }
    escCancelledDeleteIdsRef.current.delete(sessionId);
    deleteArmIdRef.current = sessionId;
    if (opts?.ungroup) {
      setDeleteConfirmSessionId(null);
      setJustKilledSessionId(null);
      setUngroupConfirmSessionId(sessionId);
    } else {
      setUngroupConfirmSessionId(null);
      setDeleteConfirmSessionId(sessionId);
      setJustKilledSessionId(opts?.justKilled ? sessionId : null);
    }
    deleteArmTimerRef.current = setTimeout(() => {
      deleteArmTimerRef.current = null;
      deleteArmIdRef.current = null;
      setDeleteConfirmSessionId(null);
      setUngroupConfirmSessionId(null);
      setJustKilledSessionId(null);
    }, FLEET_DELETE_ARM_MS);
  }, []);

  const dispatchingRef = useRef(false);
  /** densable attach.newSessionOpening / beginNewSession generation. */
  const newSessionOpeningRef = useRef(false);
  const [newSessionOpening, setNewSessionOpening] = useState(false);
  const newSessionAttemptRef = useRef(0);
  /** densable attach.attachingJobId. */
  const attachingJobIdRef = useRef<string | null>(null);
  const [settingPicker, setSettingPicker] = useState<SettingPickerState | null>(null);
  const mountedRef = useRef(true);
  const resumePickerGenRef = useRef(0);

  // Official gg `Y` / `Z=!Y||!!d?.startsWith("remote-")`. `d` = initialJobId.
  const simpleView = isFleetSimpleViewEnabled();
  const simpleWantsRemote = fleetSimpleWantsRemote({
    simpleView,
    initialJobId: restoreSessionId,
  });

  const data = useAgentViewData({
    cwdFilter,
    currentSessionId,
    simpleWantsRemote,
    fleetSpawnExtraArgs,
    setError,
  });
  const {
    sessions,
    setSessions,
    jobStatesBySessionId,
    terminalHolders,
    logTails,
    deleteRefusals,
    setDeleteRefusals,
    loopKicks,
    overlaidLoadLanded,
    adoptedPeers,
    remoteJobs,
    pendings,
    setPendings,
    statuses,
    loopJobIds,
    deletedJobIdsRef,
    tombstoneJob,
    refresh,
    remoteJobOf,
    stopRemote,
    archiveRemote,
    pinnedSessionsRef,
    userRemovedPinnedRef,
    markUserRemovedPinned,
  } = data;

  useEffect(
    () => () => {
      mountedRef.current = false;
      resumePickerGenRef.current += 1;
      cancelPeekTap();
      if (exitArmTimerRef.current) clearTimeout(exitArmTimerRef.current);
      if (deleteArmTimerRef.current) clearTimeout(deleteArmTimerRef.current);
    },
    [cancelPeekTap],
  );

  const [commands, setCommands] = useState<Command[]>([]);
  /** Official fleet templates list (e$a `t` arg) for @mention / leading token. */
  const [fleetTemplates, setFleetTemplates] = useState<TemplateInfo[]>([]);
  /** Local routines list (e$a `n` arg) — cloud routines not wired. */
  const [fleetRoutines, setFleetRoutines] = useState<RoutineInfo[]>([]);
  const [suggestions, setSuggestions] = useState<SuggestionItem[]>([]);
  const [selectedSuggestion, setSelectedSuggestion] = useState(0);
  const [hoveredSuggestion, setHoveredSuggestion] = useState<string | null>(null);
  /** densable vo / Ki — tab toggles all-template browse when query is empty. */
  const [showAllAgents, setShowAllAgents] = useState(false);
  /** densable Id = Yk().hasToken — snapshot once at mount; #154 suppresses /login under Enterprise Admin Console org sign-in. */
  const hasCredentials = useMemo(() => getAuthTokenSource().hasToken || isEnterpriseAdminConsoleSignIn(), []);

  // Auto-focus dispatch when no sessions (skip if we're restoring position)
  useEffect(() => {
    if (sessions.length === 0 && focusArea === 'list' && !restoreSessionId) {
      setFocusArea('dispatch');
    }
  }, [sessions.length, focusArea, restoreSessionId]);

  // Header display values (densable: Wa sessionModel / dispatchDefaults.model / getMainLoopModel + hxe path truncate)
  const termWidth = process.stdout.columns ?? 80;
  const modelDisplay = sessionModel
    ? `${renderModelName(sessionModel)} (session)`
    : renderModelName(dispatchDefaults?.model ?? getMainLoopModel());

  // Load commands + fleet templates/routines for dispatch autocomplete
  useEffect(() => {
    let cancelled = false;
    void import('../../commands.js')
      .then(({ getCommands }) => getCommands(process.cwd()))
      .then(loaded => {
        if (!cancelled) setCommands(loaded);
      })
      .catch(() => {});
    try {
      setFleetTemplates(listTemplates());
    } catch {
      setFleetTemplates([]);
    }
    try {
      setFleetRoutines(listRoutines());
    } catch {
      setFleetRoutines([]);
    }
    // densable UCy — backfill agentLastUsed from job createdAt (rK analog).
    void listAllJobs()
      .catch(() => [])
      .then(jobs => {
        if (cancelled) return;
        const rows = jobs.map(j => ({
          template: j.state.template,
          createdAt: j.state.createdAt,
        }));
        saveGlobalConfig(c => {
          const { next, changed } = migrateAgentLastUsedFromJobs(c.agentLastUsed ?? {}, rows);
          return changed ? { ...c, agentLastUsed: next } : c;
        });
        const persisted = getGlobalConfig().agentLastUsed ?? {};
        if (!cancelled) setAgentLastUsed(persisted);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // densable: if(_t) Ki(!1) — typing closes all-agent browse.
  useEffect(() => {
    if (dispatchInput) setShowAllAgents(false);
  }, [dispatchInput]);

  // Slash stays generateCommandSuggestions. Else densable FCy.
  useEffect(() => {
    if (dispatchMode === 'bash') {
      setSuggestions([]);
      return;
    }
    if (dispatchInput.startsWith('/')) {
      // Official leftover always u(t) — FCy has no focusArea gate.
      const items = generateCommandSuggestions(dispatchInput, commands);
      setSuggestions(items.slice(0, 8));
      setSelectedSuggestion(0);
      return;
    }
    const cwdMap = buildCwdBasenameMap(sessions);
    const parsed = parseDispatch(
      dispatchInput,
      fleetTemplates.map(t => ({ name: t.name })),
      cwdMap,
      fleetRoutines.map(r => ({ name: r.name })),
    );
    const items = buildFleetComposerSuggestions(dispatchInput, {
      templates: fleetTemplates,
      routines: fleetRoutines,
      repos: cwdMap,
      dispatch: parsed,
      showAllAgents,
      lastUsed: agentLastUsed,
    }).map(s => ({
      id: `${s.kind}:${s.name}`,
      displayText: fleetSuggestionDisplayText(s),
      description: s.description || s.kind,
    }));
    setSuggestions(items);
    setSelectedSuggestion(0);
  }, [dispatchInput, commands, dispatchMode, sessions, fleetTemplates, fleetRoutines, showAllAgents, agentLastUsed]);

  const voiceEnabled = feature('VOICE_MODE') ? viewMode === 'reply' : false;
  const handleVoiceTranscript = useCallback(
    (text: string) => {
      if (viewMode === 'reply') {
        setReplyInput(prev => (prev ? `${prev} ${text}` : text));
      }
    },
    [viewMode],
  );

  const voice = voiceModule?.useVoice({
    onTranscript: handleVoiceTranscript,
    enabled: voiceEnabled,
    focusMode: false,
  }) ?? { state: 'idle' as const, handleKeyEvent: () => {} };
  // Official 2.1.333 (#233) `jhn()` / `Ap()`: suppress animated recording cursor
  // when screen reader mode or reduced motion is active so input does not redraw continuously.
  const isScreenReaderActive = isScreenReaderModeEnabled();
  const prefersReducedMotion = Boolean(getInitialSettings().prefersReducedMotion);
  const showAnimatedVoiceCursor = shouldAnimateAgentViewVoiceCursor({
    voiceState: voice.state,
    prefersReducedMotion,
    isScreenReaderActive,
  });
  void showAnimatedVoiceCursor;

  // -------------------------------------------------------------------------
  // Computed values
  // -------------------------------------------------------------------------

  // Official rp Ct/Mt/Lt — leftover SessionEntry list (no second rp).
  // Official gg `Zs=!1` — showRemoteTabs stays false.
  // Official `nt=Z?xe:Oy`.
  const listSessions = useMemo(
    () =>
      fleetRpMerge({
        sessions,
        adoptedPeers,
        remoteJobs: simpleWantsRemote ? remoteJobs : EMPTY_REMOTE_JOBS,
        pendings,
        peersEnabled: isFleetPeersWanted(),
        showRemoteTabs: false,
        simpleWantsRemote,
        cwdFilter,
      }),
    [sessions, adoptedPeers, remoteJobs, pendings, cwdFilter, simpleWantsRemote],
  );

  // Soft-archived sessions live under Earlier; main bands exclude them.
  const { active: rawMainSessions, earlier: rawEarlierSessions } = useMemo(
    () => partitionArchivedSessions(listSessions),
    [listSessions],
  );
  const queryIsFilter = dispatchMode !== 'bash' && /^(?:[asong]:(?!\\))/i.test(dispatchInput.trimStart());
  const { filtered: mainSessions, earlierVisible: earlierSessions } = useMemo(
    () => filterAgentViewSessions(rawMainSessions, rawEarlierSessions, queryIsFilter, dispatchInput),
    [rawMainSessions, rawEarlierSessions, queryIsFilter, dispatchInput],
  );
  const filtered = mainSessions;
  const pinned = mainSessions.filter(s => s.pinned);
  const unpinned = mainSessions.filter(s => !s.pinned);
  const blocked = unpinned.filter(s => deriveBand(s) === 'blocked');
  const review = unpinned.filter(s => deriveBand(s) === 'review');
  const active = unpinned.filter(s => deriveBand(s) === 'active');
  const done = unpinned.filter(s => deriveBand(s) === 'completed');
  const termRows = process.stdout.rows || 54;
  const runningCount = mainSessions.filter(s => {
    const band = deriveBand(s);
    return band === 'active' || band === 'blocked' || band === 'review';
  }).length;

  const cwdGroups = useMemo(() => buildCwdGroups(mainSessions, groupMode), [mainSessions, groupMode]);
  const customGroups = useMemo(() => buildCustomGroups(mainSessions, groupMode), [mainSessions, groupMode]);

  // densable oxy — computed before XFa so simple compactHeader can use needs+live.
  const simpleBuilt = useMemo(() => {
    if (!simpleView) return null;
    return buildSimpleModeFlatRows({
      sessions: mainSessions,
      now: Date.now(),
      terminalRows: termRows,
      showFinishedEarlier: doneCapExpanded,
      fallbackOrigin: getCwd(),
    });
  }, [simpleView, mainSessions, termRows, doneCapExpanded]);

  // densable XFa(rows, t) → doneCap + wpe(compactHeader).
  const { doneCap: xfaDoneCap, compactHeader } = useMemo(
    () =>
      computeAgentViewHeaderBudget({
        simpleBuilt,
        groupMode,
        cwdGroups,
        customGroups,
        mainSessionsCount: mainSessions.length,
        termRows,
        pinnedCount: pinned.length,
        reviewCount: review.length,
        blockedCount: blocked.length,
        activeCount: active.length,
        doneCount: done.length,
        earlierCount: earlierSessions.length,
        foldedGroups,
      }),
    [
      simpleBuilt,
      groupMode,
      cwdGroups,
      customGroups,
      mainSessions.length,
      termRows,
      pinned.length,
      review.length,
      blocked.length,
      active.length,
      done.length,
      earlierSessions.length,
      foldedGroups,
    ],
  );

  // densable zwf: only fold when done+earlier >= doneCap+JFa(3); else Infinity.
  const doneCap = fleetDoneFoldAt(done.length, earlierSessions.length, xfaDoneCap);

  // densable RU stats via O7e (not list-band): pinned busy → active, PR-done → completed.
  const statsBlocked = mainSessions.filter(s => deriveStatsBand(s) === 'blocked').length;
  const statsActive = mainSessions.filter(s => deriveStatsBand(s) === 'active').length;
  const statsCompleted = mainSessions.filter(s => deriveStatsBand(s) === 'completed').length + earlierSessions.length;
  const simpleWorkingCount = useMemo(
    () =>
      computeSimpleWorkingCount({
        simpleBuilt,
        mainSessions,
        statuses,
        terminalHolders,
        pendings,
      }),
    [simpleBuilt, mainSessions, statuses, terminalHolders, pendings],
  );

  // Flat row list: headers selectable; official state order + doneCap fold.
  const flatRows: FleetFlatRow[] = useMemo(
    () =>
      buildAgentViewFlatRows({
        simpleBuilt,
        groupMode,
        cwdGroups,
        customGroups,
        pinned,
        review,
        blocked,
        active,
        done,
        foldedGroups,
        doneCap,
        doneCapExpanded,
        earlierSessions,
        earlierExpanded,
      }),
    [
      simpleBuilt,
      groupMode,
      cwdGroups,
      customGroups,
      pinned,
      review,
      blocked,
      active,
      done,
      foldedGroups,
      doneCap,
      doneCapExpanded,
      earlierSessions,
      earlierExpanded,
    ],
  );

  const currentRow = flatRows[selectedIndex] as FleetFlatRow | undefined;
  const rawSelectedSession =
    currentRow?.kind === 'job' || currentRow?.kind === 'earlier' ? currentRow.session : undefined;
  const replyBoxActive = previewOpen || viewMode === 'reply';
  const pinnedResolution = useMemo(
    () =>
      replyBoxActive && pinnedReplySessionId
        ? resolvePinnedReplySession(pinnedReplySessionId, flatRows, sessions, rawSelectedSession)
        : { session: rawSelectedSession, rowIndex: -1 },
    [replyBoxActive, pinnedReplySessionId, flatRows, sessions, rawSelectedSession],
  );
  const selectedSession = pinnedResolution.session;
  // densable Wa/LUt: hxe(path, max(Ys-11-(model?width+3:0), 10))
  const launcherCwd = getCwd();
  const targetCwd = selectedSession?.cwd || launcherCwd;
  const rawCwd = targetCwd;
  const isCustomTargetCwd = targetCwd !== launcherCwd && targetCwd !== canonicalLauncherCwd;
  const modelWidth = stringWidth(modelDisplay);
  const pathBudget = Math.max(termWidth - 11 - (modelWidth > 0 ? modelWidth + 3 : 0), 10);
  const cwdDisplay = truncatePathMiddle(rawCwd, pathBudget);
  const openableJobs = flatRows
    .filter((r): r is Extract<FleetFlatRow, { kind: 'job' | 'earlier' }> => r.kind === 'job' || r.kind === 'earlier')
    .map(r => r.session);
  // Gold canDispatchAndOpen: cm==="local" && EHt(). AgentView is the local tab.
  const canDispatchAndOpen = canFleetDispatchAndOpen('local', supportsExtendedKeys());
  const selectedBand = selectedSession ? deriveBand(selectedSession) : undefined;
  const selectedIsTerminal = selectedBand === 'completed' || selectedBand === 'review';
  const footerHints = buildFleetFooterHints({
    focusArea,
    viewMode,
    deletePending: !!deleteConfirmSessionId || !!ungroupConfirmSessionId,
    ungroupPending: !!ungroupConfirmSessionId,
    justKilled: !!justKilledSessionId && justKilledSessionId === deleteConfirmSessionId,
    backend: selectedSession?.engine,
    canDelete: selectedSession
      ? selectedIsTerminal
        ? fleetDeleteActionForBackend(selectedSession.engine)
        : 'stop'
      : undefined,
    canGoBack: Boolean(currentSessionId),
    canSwitchViews: !simpleView,
    rowKind: currentRow?.kind,
    band: selectedBand,
    canPin: !!selectedSession,
    canGroup: !!selectedSession,
    canRename: !!selectedSession,
    canMention: mainSessions.length > 0 || fleetTemplates.length > 0 || fleetRoutines.length > 0,
    bashMode: dispatchMode === 'bash',
    pinned: selectedSession?.pinned,
    openSlots: Math.min(9, openableJobs.length),
    exitArmed,
    exitArmedKind,
    runningCount,
    helpOpen,
    canDispatchAndOpen,
  });

  const groupSessionCount = (group: string): number => {
    if (group === 'pinned') return pinned.length;
    if (group === 'review') return review.length;
    if (group === 'blocked') return blocked.length;
    if (group === 'working') return active.length;
    if (group === 'done') return done.length;
    if (group === 'earlier') return earlierSessions.length;
    if (group.startsWith('dir:')) {
      const cwd = group.slice(4);
      return cwdGroups?.find(([c]) => c === cwd)?.[1].length ?? 0;
    }
    if (group.startsWith('group:')) {
      const name = group.slice(6);
      return customGroups?.find(([c]) => c === name)?.[1].length ?? 0;
    }
    return 0;
  };

  // Official $hO column widths across all sessions (label / age / artifact).
  const cols = useMemo(() => computeFleetColumnWidths(sessions, jobLabel), [sessions]);

  // Official isOrigin: job.id === initialJobId (`_`). Prefer currentSessionId
  // (REPL left-arrow), then restoreSessionId / CLAUDE_AGENTS_SELECT.
  const originSessionId = currentSessionId ?? restoreSessionId;
  const isOriginSession = useCallback(
    (s: SessionEntry): boolean => isOriginSessionId(s, originSessionId),
    [originSessionId],
  );
  // Official VF = Bj.some(Z_ => Z_.id === _)
  const originSessionPresent = useMemo(
    () => !!originSessionId && sessions.some(isOriginSession),
    [originSessionId, sessions, isOriginSession],
  );

  // Restore selection after returning from an attached session
  const restoredRef = useRef(false);
  const homeIdxAppliedRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current || !restoreSessionId || flatRows.length === 0) return;
    const idx = flatRows.findIndex(
      r =>
        (r.kind === 'job' || r.kind === 'earlier') &&
        (r.session.sessionId === restoreSessionId ||
          r.session.short === restoreSessionId ||
          r.session.sessionId?.startsWith(restoreSessionId) ||
          r.session.short?.startsWith(restoreSessionId)),
    );
    if (idx >= 0) {
      setMouseSelectedIndex(null);
      setSelectedIndex(idx);
      setFocusArea('list');
      restoredRef.current = true;
      homeIdxAppliedRef.current = true;
    }
  }, [flatRows, restoreSessionId]);

  // densable Wky homeIdx — grouped view lands on the first same-cwd job, not the header.
  useEffect(() => {
    if (homeIdxAppliedRef.current || restoredRef.current) return;
    if (flatRows.length === 0) return;
    if (restoreSessionId && !restoredRef.current) {
      const pending = flatRows.some(
        r =>
          (r.kind === 'job' || r.kind === 'earlier') &&
          (r.session.sessionId === restoreSessionId ||
            r.session.short === restoreSessionId ||
            r.session.sessionId?.startsWith(restoreSessionId) ||
            r.session.short?.startsWith(restoreSessionId)),
      );
      if (pending) return;
    }
    homeIdxAppliedRef.current = true;
    setMouseSelectedIndex(null);
    // densable ot = k ? 0 : Wky — simple homes on + new session.
    setSelectedIndex(simpleView ? 0 : fleetHomeIdx(flatRows, getCwd()));
  }, [flatRows, restoreSessionId, simpleView]);

  // Clamp selection (avoid landing on a section header after bottom-row deletion)
  useEffect(() => {
    if (selectedIndex >= flatRows.length && flatRows.length > 0) {
      setMouseSelectedIndex(null);
      setSelectedIndex(findNonHeaderRowIndex(flatRows, flatRows.length - 1));
    }
  }, [flatRows, selectedIndex]);

  // Official fl: scroll focused row into view inside main ScrollBox
  useLayoutEffect(() => {
    if (!focusedRowRef.current || mouseSelectedIndex === selectedIndex) return;
    if (selectedIndex === 0) {
      scrollRef.current?.scrollTo(0);
      return;
    }
    const offset = currentRow?.kind === 'header' ? -1 : 0;
    scrollRef.current?.scrollToElement(focusedRowRef.current, offset, { block: 'nearest' });
  }, [selectedIndex, mouseSelectedIndex, termRows, currentRow?.kind]);

  // Official 2.1.354 (#47): capture the target session ID when opening the
  // reply box (`previewOpen` or `viewMode === 'reply'`), and follow its new
  // row index across list re-sorts instead of closing the box or targeting
  // a different session.
  useEffect(() => {
    if (replyBoxActive) {
      if (!pinnedReplySessionId && rawSelectedSession) {
        setPinnedReplySessionId(rawSelectedSession.sessionId ?? rawSelectedSession.short ?? null);
      }
    } else if (pinnedReplySessionId !== null) {
      setPinnedReplySessionId(null);
    }
  }, [replyBoxActive, pinnedReplySessionId, rawSelectedSession]);

  useEffect(() => {
    if (
      replyBoxActive &&
      pinnedReplySessionId &&
      pinnedResolution.rowIndex >= 0 &&
      pinnedResolution.rowIndex !== selectedIndex
    ) {
      setSelectedIndex(pinnedResolution.rowIndex);
    }
  }, [replyBoxActive, pinnedReplySessionId, pinnedResolution.rowIndex, selectedIndex]);

  // Close preview only if the pinned session itself disappeared completely
  useEffect(() => {
    if (previewOpen && !selectedSession) {
      setPreviewOpen(false);
    }
  }, [previewOpen, selectedSession]);

  // Sync per-job peek reply draft when focused job changes while preview is open
  const selectedPeekKey = selectedSession?.short ?? selectedSession?.sessionId ?? '';
  useEffect(() => {
    if (!previewOpen || !selectedPeekKey) return;
    const saved = peekReplyDraftsRef.current[selectedPeekKey] ?? '';
    const isBash = saved.startsWith('!');
    const body = isBash ? saved.slice(1) : saved;
    setPeekMode(isBash ? 'bash' : 'prompt');
    setPeekReplyInput(body);
    setPeekReplyCursor(body.length);
    setPeekReplyError(null);
  }, [previewOpen, selectedPeekKey]);

  useEffect(() => {
    if (!previewOpen || !selectedPeekKey) return;
    const serialized = peekMode === 'bash' ? `!${peekReplyInput}` : peekReplyInput;
    if (serialized) {
      peekReplyDraftsRef.current[selectedPeekKey] = serialized;
    } else {
      delete peekReplyDraftsRef.current[selectedPeekKey];
    }
  }, [previewOpen, selectedPeekKey, peekReplyInput, peekMode]);

  const existingGroupNames = useMemo(() => {
    const set = new Set<string>();
    for (const s of sessions) {
      if (s.group?.trim()) set.add(s.group.trim());
    }
    return set;
  }, [sessions]);

  const matchingGroupSuggestions = useMemo(() => {
    if (viewMode !== 'group') return [];
    const cur = selectedSession?.group?.trim();
    const trimmed = groupValue.trim();
    const lower = trimmed.toLowerCase();
    return [...existingGroupNames]
      .filter(g => g !== cur && g.toLowerCase().startsWith(lower))
      .sort((a, b) => {
        const aExactCase = a.startsWith(trimmed);
        const bExactCase = b.startsWith(trimmed);
        return aExactCase !== bExactCase ? (aExactCase ? -1 : 1) : a.localeCompare(b);
      });
  }, [viewMode, selectedSession?.group, groupValue, existingGroupNames]);

  useEffect(() => {
    const trimmed = groupValue.trim();
    const cur = selectedSession?.group?.trim() ?? '';
    setGroupPickIdx(
      viewMode === 'group' && trimmed !== '' && trimmed !== cur && matchingGroupSuggestions.length > 0 ? 0 : -1,
    );
  }, [viewMode, groupValue, selectedSession?.group, matchingGroupSuggestions.length]);

  const groupSuggestionsOpen =
    viewMode === 'group' &&
    !groupPristine &&
    groupValue.trim() !== '' &&
    groupValue.trim() !== (selectedSession?.group?.trim() ?? '') &&
    matchingGroupSuggestions.length > 0;

  useLayoutEffect(() => {
    if (groupSuggestionsOpen && groupSuggestionsRef.current) {
      scrollRef.current?.scrollToElement(groupSuggestionsRef.current, 0, { block: 'nearest' });
    }
  }, [groupSuggestionsOpen, groupPickIdx]);

  const onlyOrigin = useMemo(
    () => mainSessions.length === 0 || mainSessions.every(s => isOriginSession(s)),
    [mainSessions, isOriginSession],
  );

  // -------------------------------------------------------------------------
  // Actions, keybindings & input
  // -------------------------------------------------------------------------

  const actions = useAgentViewActions({
    sessions,
    setSessions,
    mainSessions,
    flatRows,
    openableJobs,
    selectedIndex,
    setSelectedIndex,
    setMouseSelectedIndex,
    simpleView,
    groupMode,
    setGroupMode,
    setDoneCapExpanded,
    dispatchInput,
    setDispatchInput,
    setCursorOffset,
    dispatchMode,
    setDispatchMode,
    setVimMode,
    dispatchVimSetModeRef,
    pastesRef,
    imagePastesRef,
    pasteIdRef,
    sessionModel,
    setSessionModel,
    sessionEffort,
    setSessionEffort,
    sessionFastMode,
    setSessionFastMode,
    effectiveDispatchDefaults,
    fleetRelaunchExtraArgs,
    fleetSpawnExtraArgs,
    cwdFilter,
    handOverDraft,
    error,
    setError,
    setInfo,
    viewMode,
    setViewMode,
    renameValue,
    setRenameValue,
    setRenameCursor,
    groupValue,
    setGroupValue,
    setGroupCursor,
    setGroupPristine,
    groupPickIdx,
    setGroupPickIdx,
    matchingGroupSuggestions,
    setResumePicker,
    setSettingPicker,
    resumePickerGenRef,
    mountedRef,
    dispatchingRef,
    newSessionOpeningRef,
    setNewSessionOpening,
    newSessionAttemptRef,
    attachingJobIdRef,
    commands,
    fleetTemplates,
    fleetRoutines,
    suggestions,
    setSuggestions,
    selectedSuggestion,
    setShowAllAgents,
    setAgentLastUsed,
    terminalHolders,
    previewOpen,
    helpOpen,
    exitArmed,
    deleteConfirmSessionId,
    setDeleteConfirmSessionId,
    setUngroupConfirmSessionId,
    deletedJobIdsRef,
    escCancelledDeleteIdsRef,
    deleteArmIdRef,
    clearDeleteArm,
    armDeleteConfirm,
    tombstoneJob,
    setDeleteRefusals,
    setPendings,
    refresh,
    remoteJobOf,
    stopRemote,
    archiveRemote,
    pinnedSessionsRef,
    userRemovedPinnedRef,
    markUserRemovedPinned,
    enteredViaLeftArrow,
    originSessionId,
    originSessionPresent,
    forceExit,
    onAction,
  });

  const selectRowByMouse = useCallback((idx: number) => {
    setFocusArea('list');
    setMouseSelectedIndex(idx);
    setSelectedIndex(idx);
  }, []);

  const selectRowByKeyboard = useCallback((idx: number | ((prev: number) => number)) => {
    // Official KH(null) on keyboard nav — restore selection bg.
    setMouseSelectedIndex(null);
    setSelectedIndex(idx);
  }, []);

  const clearPending = useCallback(() => {
    // densable Esc on armed: bte.add(id) then cO(null)
    if (deleteConfirmSessionId) {
      escCancelledDeleteIdsRef.current.add(deleteConfirmSessionId);
    }
    if (ungroupConfirmSessionId) {
      escCancelledDeleteIdsRef.current.add(ungroupConfirmSessionId);
    }
    clearDeleteArm();
  }, [clearDeleteArm, deleteConfirmSessionId, ungroupConfirmSessionId]);

  const dispatchVim = useAgentViewKeybindings({
    simpleView,
    clearPending,
    cycleGroupMode: actions.cycleGroupMode,
    handlePin: actions.handlePin,
    focusArea,
    handleRenameStart: actions.handleRenameStart,
    handleGroupStart: actions.handleGroupStart,
    dispatchMode,
    dispatchInput,
    setDispatchInput,
    cursorOffset,
    setCursorOffset,
    flatRows,
    selectedIndex,
    suggestions,
    previewOpen,
    fleetTemplates,
    fleetRoutines,
    sessions,
    selectRowByKeyboard,
    newSessionOpeningRef,
    attachingJobIdRef,
    deleteConfirmSessionId,
    ungroupConfirmSessionId,
    viewMode,
    setError,
    termWidth,
    setVimMode,
    dispatchVimSetModeRef,
  });

  useAgentViewInput({
    resumePicker,
    setResumePicker,
    resumePickerGenRef,
    resumePastAsBackground: actions.resumePastAsBackground,
    settingPicker,
    setSettingPicker,
    setSessionModel,
    setSessionEffort,
    setSessionFastMode,
    setInfo,
    setError,
    previewOpen,
    setPreviewOpen,
    selectedSession,
    jobStatesBySessionId,
    deleteConfirmSessionId,
    clearDeleteArm,
    armDeleteConfirm,
    handleDelete: actions.handleDelete,
    handleStopThenArmDelete: actions.handleStopThenArmDelete,
    peekReplyInput,
    setPeekReplyInput,
    peekReplyCursor,
    setPeekReplyCursor,
    peekMode,
    setPeekMode,
    setPeekReplyError,
    peekReplyDraftsRef,
    peekSendingRef,
    checkAndAttach: actions.checkAndAttach,
    onAction,
    viewMode,
    setViewMode,
    groupValue,
    setGroupValue,
    groupCursor,
    setGroupCursor,
    groupPristine,
    setGroupPristine,
    groupPickIdx,
    setGroupPickIdx,
    matchingGroupSuggestions,
    handleGroupConfirm: actions.handleGroupConfirm,
    renameValue,
    setRenameValue,
    renameCursor,
    setRenameCursor,
    handleRenameConfirm: actions.handleRenameConfirm,
    replyInput,
    setReplyInput,
    getSelectedSession: actions.getSelectedSession,
    voiceEnabled,
    voice,
    helpOpen,
    setHelpOpen,
    cancelPeekTap,
    schedulePeekTap,
    ungroupConfirmSessionId,
    clearPending,
    dispatchInput,
    setDispatchInput,
    cursorOffset,
    setCursorOffset,
    cursorOffsetRef,
    dispatchMode,
    setDispatchMode,
    handleCtrlCDoublePress,
    simpleView,
    suggestions,
    setSelectedSuggestion,
    applySelectedSuggestion: actions.applySelectedSuggestion,
    handleReorder: actions.handleReorder,
    focusArea,
    setFocusArea,
    handleGroupStart: actions.handleGroupStart,
    openJobBySlot: actions.openJobBySlot,
    fleetTemplates,
    fleetRoutines,
    sessions,
    flatRows,
    selectedIndex,
    setSelectedIndex,
    selectRowByKeyboard,
    groupMode,
    termRows,
    dispatchVim,
    dispatchVimSetModeRef,
    vimMode,
    setVimMode,
    showAllAgents,
    setShowAllAgents,
    currentRow,
    openNewSessionRow: actions.openNewSessionRow,
    queryIsFilter,
    info,
    killedDraftRef,
    escClearHintTimerRef,
    handleUngroupAll: actions.handleUngroupAll,
    handleUngroup: actions.handleUngroup,
    handleDispatch: actions.handleDispatch,
    canDispatchAndOpen,
    handleEscExit: actions.handleEscExit,
    earlierExpanded,
    setEarlierExpanded,
    setFoldedGroups,
    setDoneCapExpanded,
    handleUnarchive: actions.handleUnarchive,
    handleArchive: actions.handleArchive,
    hasCredentials,
    pastesRef,
    imagePastesRef,
    pasteIdRef,
  });

  // densable FleetView: let E7=vvh(yC,or().copyOnSelect??!0); onKeyDownCapture:E7
  const selectionForClear = useSelection();
  const lastCopiedRef = useRef<string | null>(null);
  const selectionKeyDownCapture = useMemo(
    () => createSelectionClearKeyDownCapture(selectionForClear, lastCopiedRef),
    [selectionForClear],
  );

  // densable GP isActive: Ct — leftover always u(t); cursor not gated on focusArea.
  const composerActive = isFleetComposerActive({
    simpleView,
    previewOpen,
    renaming: viewMode === 'rename',
    groupEdit: viewMode === 'group',
    attaching: viewMode === 'reply',
    resumePicker: resumePicker !== null || settingPicker !== null,
  });

  return (
    <AlternateScreen
      mouseTracking={(() => {
        try {
          const { mouseTrackingProp } =
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            require('../../utils/fullscreen.js') as typeof import('../../utils/fullscreen.js');
          return mouseTrackingProp();
        } catch {
          return process.env.CLAUDE_CODE_DISABLE_MOUSE ? 'off' : 'full';
        }
      })()}
    >
      <Box
        flexDirection="column"
        flexGrow={1}
        onKeyDownCapture={selectionKeyDownCapture}
        onWheel={e => {
          if (previewOpen) return;
          e.preventDefault();
          scrollRef.current?.scrollBy(e.deltaY > 0 ? 3 : -3);
        }}
      >
        <AgentsSelectionChrome lastCopiedRef={lastCopiedRef} />
        {/* Top: scrollable list area (2.1.289 fl ScrollBox) */}
        <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1} paddingTop={1} stickyScroll={false}>
          <AgentViewHeader
            compactHeader={compactHeader}
            termWidth={termWidth}
            simpleView={simpleView}
            modelDisplay={modelDisplay}
            cwdDisplay={cwdDisplay}
            isCustomTargetCwd={isCustomTargetCwd}
            simpleBuilt={simpleBuilt}
            simpleWorkingCount={simpleWorkingCount}
            statsBlocked={statsBlocked}
            statsActive={statsActive}
            statsCompleted={statsCompleted}
            currentSessionId={currentSessionId}
            error={error}
            info={info}
          />
          <AgentViewSessionList
            flatRows={flatRows}
            selectedIndex={selectedIndex}
            mouseSelectedIndex={mouseSelectedIndex}
            focusedRowRef={focusedRowRef}
            groupSuggestionsRef={groupSuggestionsRef}
            foldedGroups={foldedGroups}
            setFoldedGroups={setFoldedGroups}
            earlierExpanded={earlierExpanded}
            setEarlierExpanded={setEarlierExpanded}
            setDoneCapExpanded={setDoneCapExpanded}
            groupMode={groupMode}
            done={done}
            groupSessionCount={groupSessionCount}
            ungroupConfirmSessionId={ungroupConfirmSessionId}
            deleteConfirmSessionId={deleteConfirmSessionId}
            justKilledSessionId={justKilledSessionId}
            newSessionOpening={newSessionOpening}
            overlaidLoadLanded={overlaidLoadLanded}
            error={error}
            hasCredentials={hasCredentials}
            viewMode={viewMode}
            groupValue={groupValue}
            groupCursor={groupCursor}
            groupPristine={groupPristine}
            groupPickIdx={groupPickIdx}
            existingGroupNames={existingGroupNames}
            matchingGroupSuggestions={matchingGroupSuggestions}
            groupSuggestionsOpen={groupSuggestionsOpen}
            renameValue={renameValue}
            renameCursor={renameCursor}
            isOriginSession={isOriginSession}
            terminalHolders={terminalHolders}
            logTails={logTails}
            deleteRefusals={deleteRefusals}
            loopJobIds={loopJobIds}
            loopKicks={loopKicks}
            statuses={statuses}
            pendings={pendings}
            cols={cols}
            termWidth={termWidth}
            selectRowByMouse={selectRowByMouse}
            openNewSessionRow={actions.openNewSessionRow}
            checkAndAttach={actions.checkAndAttach}
            onAction={onAction}
            setError={setError}
            filteredCount={filtered.length}
            dispatchInput={dispatchInput}
            queryIsFilter={queryIsFilter}
            simpleView={simpleView}
            earlierSessionsCount={earlierSessions.length}
          />
        </ScrollBox>

        <AgentViewBottomComposer
          sessions={sessions}
          onlyOrigin={onlyOrigin}
          overlaidLoadLanded={overlaidLoadLanded}
          error={error}
          simpleView={simpleView}
          dispatchInput={dispatchInput}
          setDispatchInput={setDispatchInput}
          cursorOffset={cursorOffset}
          setCursorOffset={setCursorOffset}
          dispatchMode={dispatchMode}
          hasCredentials={hasCredentials}
          groupMode={groupMode}
          existingGroupNamesSize={existingGroupNames.size}
          filteredCount={filtered.length}
          helpOpen={helpOpen}
          resumePickerOpen={resumePicker !== null}
          previewOpen={previewOpen}
          viewMode={viewMode}
          groupValue={groupValue}
          replyInput={replyInput}
          suggestions={suggestions}
          setSuggestions={setSuggestions}
          selectedSuggestion={selectedSuggestion}
          hoveredSuggestion={hoveredSuggestion}
          setHoveredSuggestion={setHoveredSuggestion}
          composerActive={composerActive}
          exitArmed={exitArmed}
          footerHints={footerHints}
        />

        {resumePicker && <AgentViewResumePicker resumePicker={resumePicker} />}
        {settingPicker && <AgentViewSettingPicker settingPicker={settingPicker} />}

        {/* Official Ml + Il (@197656620) Peek / Preview opaque bottom overlay */}
        {previewOpen && selectedSession && !resumePicker && !helpOpen && (
          <FleetPeekPanel
            key={selectedSession.short ?? selectedSession.sessionId}
            session={selectedSession}
            jobState={jobStatesBySessionId.get(selectedSession.sessionId)}
            liveStatus={fleetLiveStatus(
              {
                id: selectedSession.short ?? '',
                state: {
                  state: selectedSession.daemonState,
                  tempo: selectedSession.tempo,
                  sessionId: selectedSession.sessionId,
                  resumeSessionId: selectedSession.resumeSessionId,
                  template: selectedSession.template,
                  respawnFlags: selectedSession.respawnFlags,
                  backend: selectedSession.backend,
                },
              },
              {
                statuses,
                holders: terminalHolders,
                pendings,
                heldInTerminal:
                  terminalHolderOf(
                    {
                      backend: selectedSession.backend,
                      sessionId: selectedSession.sessionId,
                      resumeSessionId: selectedSession.resumeSessionId,
                    },
                    terminalHolders,
                  ) !== undefined,
              },
            )}
            isPending={pendings.some(p => p.id === (selectedSession.short ?? ''))}
            deleteArmed={deleteConfirmSessionId === selectedSession.sessionId}
            renamingOrGrouping={viewMode === 'rename' || viewMode === 'group'}
            replyInput={peekReplyInput}
            replyCursor={peekReplyCursor}
            peekMode={peekMode}
            replyError={peekReplyError}
            termWidth={termWidth}
            termRows={termRows}
            heldInTerminal={
              terminalHolderOf(
                {
                  backend: selectedSession.backend,
                  sessionId: selectedSession.sessionId,
                  resumeSessionId: selectedSession.resumeSessionId,
                },
                terminalHolders,
              ) !== undefined
            }
          />
        )}
      </Box>
    </AlternateScreen>
  );
}

import { useInput, type Key } from '@anthropic/ink';
import type { SessionEntry } from '../../cli/bg/engine.js';
import type { SuggestionItem } from '../../components/PromptInput/PromptInputFooterSuggestions.js';
import { isVimModeEnabled } from '../../components/PromptInput/utils.js';
import type { RoutineInfo } from '../../jobs/routines.js';
import type { TemplateInfo } from '../../jobs/templates.js';
import type { VimMode } from '../../types/textInputTypes.js';
import { getCwd } from '../../utils/cwd.js';
import { getImageFromClipboard } from '../../utils/imagePaste.js';
import { getPlatform } from '../../utils/platform.js';
import {
  buildCwdBasenameMap,
  countNewlines,
  decideFleetReturnAction,
  deriveBand,
  FLEET_CLIPBOARD_IMAGE_NOT_FOUND,
  FLEET_CLIPBOARD_IMAGE_READ_FAILED,
  FLEET_PASTE_CHAR_THRESHOLD,
  fleetNewSessionRowOrigin,
  fleetViewPageJump,
  formatFleetImagePlaceholder,
  formatPastedTextPlaceholder,
  hasComposedDispatch,
  isFleetDispatchAndOpenKey,
  isFleetDispatchNewlineKey,
  isFleetImagePasteKey,
  navigateFleetViewByArrow,
  parseDispatch,
  shouldFleetViewArrowDelegateToEditor,
  shouldFleetViewEnterBashFromBang,
  shouldFleetViewReorder,
  shouldFleetViewRightOpenFocusedRow,
  shouldFleetViewSimpleViewSkipLeftover,
  shouldFleetViewTabToggleAllAgents,
  shouldFleetViewToggleHelp,
  shouldFleetViewVimHandleEscape,
  type FleetFlatRow,
  type FleetImagePaste,
} from '../fleetView/helpers.js';
import {
  handleGroupEditInput,
  handlePeekPanelInput,
  handleRenameEditInput,
  handleReplyModeInput,
  handleResumePickerInput,
  handleSettingPickerInput,
  type ModalInputContext,
} from './agentViewModalInput.js';
import {
  AGENT_VIEW_ESC_CLEAR_HINT,
  AGENT_VIEW_ESC_CLEAR_TIMEOUT_MS,
  AGENT_VIEW_RESTORE_HINT,
  AGENT_VIEW_RESTORE_HINT_TIMEOUT_MS,
  findNonHeaderRowIndex,
  restoreAgentViewKilledDraft,
  stepAgentViewEscapeDraft,
  UNGROUPED_LABEL,
} from './helpers.js';
import type { FocusArea, GroupMode } from './types.js';

type UseAgentViewInputParams = ModalInputContext & {
  helpOpen: boolean;
  setHelpOpen: React.Dispatch<React.SetStateAction<boolean>>;
  cancelPeekTap: () => void;
  schedulePeekTap: (arm: (cb: () => void) => ReturnType<typeof setTimeout>, run: () => void) => void;
  ungroupConfirmSessionId: string | null;
  clearPending: () => void;
  dispatchInput: string;
  setDispatchInput: React.Dispatch<React.SetStateAction<string>>;
  cursorOffset: number;
  setCursorOffset: React.Dispatch<React.SetStateAction<number>>;
  cursorOffsetRef: React.MutableRefObject<number>;
  dispatchMode: 'prompt' | 'bash';
  setDispatchMode: React.Dispatch<React.SetStateAction<'prompt' | 'bash'>>;
  handleCtrlCDoublePress: (kind?: 'Ctrl-C' | 'Ctrl-D') => void;
  simpleView: boolean;
  suggestions: SuggestionItem[];
  setSelectedSuggestion: React.Dispatch<React.SetStateAction<number>>;
  applySelectedSuggestion: () => void;
  handleReorder: (direction: -1 | 1) => Promise<void>;
  focusArea: FocusArea;
  setFocusArea: React.Dispatch<React.SetStateAction<FocusArea>>;
  handleGroupStart: () => void;
  openJobBySlot: (slot: number) => void;
  fleetTemplates: TemplateInfo[];
  fleetRoutines: RoutineInfo[];
  sessions: SessionEntry[];
  flatRows: FleetFlatRow[];
  selectedIndex: number;
  setSelectedIndex: React.Dispatch<React.SetStateAction<number>>;
  selectRowByKeyboard: (idx: number | ((prev: number) => number)) => void;
  groupMode: GroupMode;
  termRows: number;
  dispatchVim: { onInput: (input: string, key: Key) => void };
  dispatchVimSetModeRef: React.MutableRefObject<(mode: VimMode) => void>;
  vimMode: VimMode;
  setVimMode: React.Dispatch<React.SetStateAction<VimMode>>;
  showAllAgents: boolean;
  setShowAllAgents: React.Dispatch<React.SetStateAction<boolean>>;
  currentRow: FleetFlatRow | undefined;
  openNewSessionRow: (origin?: string) => Promise<void>;
  queryIsFilter: boolean;
  info: string | null;
  killedDraftRef: React.MutableRefObject<string | null>;
  escClearHintTimerRef: React.MutableRefObject<ReturnType<typeof setTimeout> | null>;
  handleUngroupAll: (groupName: string) => Promise<void>;
  handleUngroup: () => Promise<void>;
  handleDispatch: (andOpen?: boolean) => Promise<void>;
  canDispatchAndOpen: boolean;
  handleEscExit: () => void;
  earlierExpanded: boolean;
  setEarlierExpanded: React.Dispatch<React.SetStateAction<boolean>>;
  setFoldedGroups: React.Dispatch<React.SetStateAction<Set<string>>>;
  setDoneCapExpanded: React.Dispatch<React.SetStateAction<boolean>>;
  handleUnarchive: () => Promise<void>;
  handleArchive: () => Promise<void>;
  hasCredentials: boolean;
  pastesRef: React.MutableRefObject<Record<number, string>>;
  imagePastesRef: React.MutableRefObject<Record<number, FleetImagePaste>>;
  pasteIdRef: React.MutableRefObject<number>;
};

export function useAgentViewInput(p: UseAgentViewInputParams): void {
  const {
    helpOpen,
    setHelpOpen,
    cancelPeekTap,
    schedulePeekTap,
    previewOpen,
    setPreviewOpen,
    viewMode,
    setViewMode,
    setGroupValue,
    setRenameValue,
    deleteConfirmSessionId,
    ungroupConfirmSessionId,
    clearPending,
    clearDeleteArm,
    armDeleteConfirm,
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
    applySelectedSuggestion,
    handleReorder,
    focusArea,
    setFocusArea,
    handleGroupStart,
    openJobBySlot,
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
    resumePastAsBackground,
    openNewSessionRow,
    getSelectedSession,
    checkAndAttach,
    onAction,
    setError,
    queryIsFilter,
    info,
    setInfo,
    killedDraftRef,
    escClearHintTimerRef,
    handleUngroupAll,
    handleUngroup,
    handleDelete,
    handleStopThenArmDelete,
    handleDispatch,
    canDispatchAndOpen,
    handleEscExit,
    earlierExpanded,
    setEarlierExpanded,
    setFoldedGroups,
    setDoneCapExpanded,
    setReplyInput,
    handleUnarchive,
    handleArchive,
    hasCredentials,
    pastesRef,
    imagePastesRef,
    pasteIdRef,
  } = p;

  useInput((input, key) => {
    // densable /resume past-session overlay key handling
    if (handleResumePickerInput(input, key, p)) return;
    if (handleSettingPickerInput(input, key, p)) return;

    // Official 2.1.300 (#771): multi-character printable bursts (e.g. "up",
    // "down", "escape") must be inserted as text rather than triggering
    // key-named shortcuts or peek navigation.
    if (
      input &&
      !key.ctrl &&
      !key.meta &&
      !key.escape &&
      !key.upArrow &&
      !key.downArrow &&
      !key.leftArrow &&
      !key.rightArrow &&
      !key.return &&
      !key.tab &&
      !key.backspace &&
      !key.delete &&
      input.length > 1 &&
      viewMode === 'list' &&
      !helpOpen &&
      !previewOpen
    ) {
      const normalized = input.replace(/\r\n|\r/g, '\n');
      const nl = countNewlines(normalized);
      const at = cursorOffsetRef.current;
      if (normalized.length > FLEET_PASTE_CHAR_THRESHOLD || nl > 2) {
        const id = pasteIdRef.current++;
        pastesRef.current[id] = normalized;
        const ph = formatPastedTextPlaceholder(id, nl);
        setDispatchInput(v => v.slice(0, at) + ph + v.slice(at));
        setCursorOffset(at + ph.length);
        return;
      }
      setDispatchInput(v => v.slice(0, at) + normalized + v.slice(at));
      setCursorOffset(at + normalized.length);
      return;
    }

    // Official JIy: non-space cancels a pending peek arm.
    if (input !== ' ') {
      cancelPeekTap();
    }

    // Official JIy Esc: preview first (`if(F) i.setPreviewOpen(!1)`).
    if (key.escape && previewOpen) {
      setPreviewOpen(false);
      return;
    }

    // densable: Ctrl+C cancels transient modes / clears dispatch, else ur() double-exit.
    // Esc never arms — only Ctrl+C uses double-press (Mt footer: Press Ctrl-C again).
    // Match both parsed form (input='c'+ctrl) and raw ETX (\x03) for robustness.
    if ((input === 'c' && key.ctrl) || input === '\x03') {
      // densable: Ctrl+C cancels transient modes without disarming Mt (exit arm).
      // Only timeout / 2nd Ctrl+C / forceExit clear arm — otherwise arm →
      // rename → Ctrl+C cancel rename → need arm again becomes triple Ctrl+C.
      if (viewMode === 'rename' || viewMode === 'group') {
        setViewMode('list');
        setGroupValue('');
        setRenameValue('');
        return;
      }
      if (viewMode === 'reply') {
        setViewMode('list');
        return;
      }
      if (helpOpen) {
        setHelpOpen(false);
        return;
      }
      if (deleteConfirmSessionId || ungroupConfirmSessionId) {
        clearPending();
        return;
      }
      // densable: clear composer then still ur() — first Ctrl+C arms, second exits.
      // densable does not disarm Mt on other keys; only timeout / 2nd press / forceExit.
      if (dispatchInput) {
        setDispatchInput('');
        setCursorOffset(0);
      }
      if (dispatchMode === 'bash') {
        setDispatchMode('prompt');
      }
      handleCtrlCDoublePress('Ctrl-C');
      return;
    }

    // #1289 / #1327: Ctrl+D on empty input (or simpleView) double-presses to exit;
    // when in empty bash (`!`) mode, reset to prompt mode first so draft persistence
    // does not reopen AgentView in shell mode.
    if (
      ((input === 'd' && key.ctrl) || input === '\x04') &&
      viewMode === 'list' &&
      !helpOpen &&
      (simpleView || dispatchInput === '')
    ) {
      if (dispatchMode === 'bash' && dispatchInput === '') {
        setDispatchMode('prompt');
      }
      handleCtrlCDoublePress('Ctrl-D');
      return;
    }

    // Help overlay
    if (helpOpen) {
      if (key.escape || input === '?' || input === 'q') {
        setHelpOpen(false);
      }
      return;
    }

    // Modal handlers: peek panel, group assign, rename, reply
    if (handlePeekPanelInput(input, key, p)) return;
    if (handleGroupEditInput(input, key, p)) return;
    if (handleRenameEditInput(input, key, p)) return;
    if (handleReplyModeInput(input, key, p)) return;

    // Official JIy: shift+↑/↓ → RqA when no suggestions and !preview.
    // Not selection extend. No focusArea check.
    if (key.shift && (key.upArrow || key.downArrow) && shouldFleetViewReorder(suggestions.length, previewOpen)) {
      clearPending();
      void handleReorder(key.upArrow ? -1 : 1);
      return;
    }

    // Global chords available from list or dispatch.
    // densable CUt Agents (ctrl+s/t/f/r/↑↓) go through useKeybindings.
    // ctrl+e group is fork (gold dF has no agents:setGroup default).
    if (input === 'e' && key.ctrl && focusArea === 'list') {
      clearPending();
      handleGroupStart();
      return;
    }
    // Official alt/meta+1..9 open slot
    if (key.meta && input >= '1' && input <= '9') {
      clearPending();
      openJobBySlot(Number(input));
      return;
    }
    if (input === '?' && !key.ctrl && !key.meta && shouldFleetViewToggleHelp(dispatchInput, dispatchMode)) {
      clearPending();
      setHelpOpen(open => !open);
      return;
    }

    // Official JIy up/ctrl+p, home/end/page, down/ctrl+n — before leftover u(t).
    const rawForNav = dispatchMode === 'bash' ? `!${dispatchInput}` : dispatchInput;
    const parsedNav = parseDispatch(
      rawForNav,
      fleetTemplates.map(t => ({ name: t.name })),
      buildCwdBasenameMap(sessions),
      fleetRoutines.map(r => ({ name: r.name })),
    );
    const composedNav = hasComposedDispatch(parsedNav);
    const navByArrow = (delta: -1 | 1) => {
      selectRowByKeyboard(
        navigateFleetViewByArrow(flatRows, selectedIndex, delta, {
          hasComposedDispatch: composedNav,
          byState: groupMode === 'state',
          dispatchRepoCwd: parsedNav.cwd,
          previewOpen,
        }),
      );
      clearPending();
    };
    if (!key.shift && (key.upArrow || (key.ctrl && input === 'p'))) {
      if (key.upArrow && shouldFleetViewArrowDelegateToEditor(false, dispatchInput)) {
        dispatchVim.onInput(input, key);
        return;
      }
      if (suggestions.length > 0) {
        setSelectedSuggestion(i => Math.max(0, i - 1));
        return;
      }
      navByArrow(-1);
      return;
    }
    if (key.home || key.end || key.pageUp || key.pageDown) {
      if (suggestions.length === 0 && !composedNav) {
        const pageKey = key.home ? 'home' : key.end ? 'end' : key.pageUp ? 'pageup' : 'pagedown';
        selectRowByKeyboard(fleetViewPageJump(pageKey, selectedIndex, flatRows.length, termRows));
        clearPending();
        return;
      }
      dispatchVim.onInput(input, key);
      return;
    }
    if (!key.shift && (key.downArrow || (key.ctrl && input === 'n'))) {
      if (key.downArrow && shouldFleetViewArrowDelegateToEditor(false, dispatchInput)) {
        dispatchVim.onInput(input, key);
        return;
      }
      if (suggestions.length > 0) {
        setSelectedSuggestion(i => Math.min(suggestions.length - 1, i + 1));
        return;
      }
      navByArrow(1);
      return;
    }

    // Official JIy tab — before leftover. simpleView no-op; empty prompt toggles
    // showAllAgents; else apply suggestion. No list↔dispatch focus swap.
    if (key.tab) {
      if (simpleView) return;
      if (shouldFleetViewTabToggleAllAgents(simpleView, dispatchInput, dispatchMode, fleetTemplates.length)) {
        setShowAllAgents(v => !v);
      } else if (suggestions.length > 0) {
        applySelectedSuggestion();
      }
      return;
    }

    // Official JIy empty-right: earlier / newsession / openOrRespawn.
    // Gold `ag` @192261457: newsession → `ye(X.origin)`.
    if (key.rightArrow && shouldFleetViewRightOpenFocusedRow(!!key.shift, dispatchInput, dispatchMode, false)) {
      if (currentRow?.kind === 'earlier') {
        const past = currentRow.session;
        void resumePastAsBackground(past.sessionId ?? '', past.name || past.sessionId?.slice(0, 8) || 'resume');
      } else if (currentRow?.kind === 'newsession') {
        void openNewSessionRow(fleetNewSessionRowOrigin(currentRow, getCwd()));
      } else {
        const session = getSelectedSession();
        if (session) {
          const short = session.short ?? session.sessionId?.slice(0, 8) ?? '';
          void checkAndAttach(short, session, onAction, setError);
        }
      }
      return;
    }

    // Shared Esc-clear-draft (double-Esc + kill-buffer), Ctrl+Y restore, and confirmed Ctrl+X helpers
    const runEscClearDraft = () => {
      const step = stepAgentViewEscapeDraft({
        simpleView,
        queryIsFilter,
        dispatchInput,
        currentHint: info,
      });
      if (step.action === 'arm') {
        setInfo(AGENT_VIEW_ESC_CLEAR_HINT);
        if (escClearHintTimerRef.current) clearTimeout(escClearHintTimerRef.current);
        escClearHintTimerRef.current = setTimeout(() => {
          setInfo(prev => (prev === AGENT_VIEW_ESC_CLEAR_HINT ? null : prev));
        }, AGENT_VIEW_ESC_CLEAR_TIMEOUT_MS);
        return;
      }
      if (step.killedText !== null) {
        killedDraftRef.current = step.killedText;
      }
      setDispatchInput('');
      setCursorOffset(0);
      setDispatchMode('prompt');
      dispatchVimSetModeRef.current('INSERT');
      setVimMode('INSERT');
      setSelectedIndex(idx => findNonHeaderRowIndex(flatRows, idx));
      if (step.nextHint !== null) {
        setInfo(step.nextHint);
        if (escClearHintTimerRef.current) clearTimeout(escClearHintTimerRef.current);
        escClearHintTimerRef.current = setTimeout(() => {
          setInfo(prev => (prev === step.nextHint ? null : prev));
        }, AGENT_VIEW_RESTORE_HINT_TIMEOUT_MS);
      } else if (info === AGENT_VIEW_ESC_CLEAR_HINT) {
        setInfo(null);
      }
    };

    const runCtrlXConfirmed = () => {
      // densable R4e("x"): active/blocked first X = stop+arm justKilled; second X = delete.
      // completed first X = arm delete; second X = delete. Grouped jobs: ungroup arm first.
      if (currentRow?.kind === 'header' && currentRow.group.startsWith('group:')) {
        const gname = currentRow.group.slice(6);
        if (gname === UNGROUPED_LABEL) return;
        const token = `group:${gname}`;
        if (ungroupConfirmSessionId === token) {
          clearDeleteArm();
          void handleUngroupAll(gname);
        } else {
          armDeleteConfirm(token, { ungroup: true });
        }
        return;
      }
      const session = getSelectedSession();
      if (!session) {
        // #56 / #61: never bulk-delete a section when focused on a header/fold row
        return;
      }
      // Prefer ungroup when job is in a custom group and second press is ungroup-confirm
      if (session.group && ungroupConfirmSessionId === session.sessionId) {
        clearDeleteArm();
        void handleUngroup();
        return;
      }
      if (deleteConfirmSessionId === session.sessionId) {
        // densable second X → delete (works for justKilled arm too)
        clearDeleteArm();
        void handleDelete();
        return;
      }
      // First press: grouped jobs offer ungroup; active/blocked stop+arm; else arm delete.
      if (session.group) {
        armDeleteConfirm(session.sessionId, { ungroup: true });
      } else {
        const band = deriveBand(session);
        if (band === 'blocked' || band === 'active') {
          void handleStopThenArmDelete(session);
        } else {
          armDeleteConfirm(session.sessionId);
        }
      }
    };

    // Dispatch input handling (with cursor / bash / paste / multiline support)
    if (focusArea === 'dispatch') {
      // densable 2.1.212 #14 / 2.1.248 #45 leftover: shift+enter or ctrl+j
      // inserts a newline. Gold Lc: !ctrl && willInsertNewline → editor.
      if (isFleetDispatchNewlineKey(key, input)) {
        setDispatchInput(v => v.slice(0, cursorOffset) + '\n' + v.slice(cursorOffset));
        setCursorOffset(o => o + 1);
        return;
      }
      if (key.return) {
        if (suggestions.length > 0) {
          applySelectedSuggestion();
          return;
        }
        if (dispatchInput.trim() || dispatchMode === 'bash') {
          // Gold Lc Ne=d.ctrl: dispatch then attach when canDispatchAndOpen.
          void handleDispatch(isFleetDispatchAndOpenKey(key) && canDispatchAndOpen);
        } else if (
          decideFleetReturnAction({
            parsed: parsedNav,
            focusedKind: currentRow?.kind,
          }) === 'newsession'
        ) {
          void openNewSessionRow(fleetNewSessionRowOrigin(currentRow, getCwd()));
        }
        return;
      }
      // Official GP onSpaceOnEmpty → nt() = setPreviewOpen(!preview).
      if (input === ' ' && !key.ctrl && !key.meta && !dispatchInput && dispatchMode === 'prompt') {
        schedulePeekTap(
          cb => setTimeout(cb, 0),
          () => setPreviewOpen(open => !open),
        );
        return;
      }
      // Official JIy Esc: vim INSERT/nonempty → NORMAL and keep text.
      if (key.escape) {
        // Official JIy Esc: preview/help/debug then showAllAgents before vim.
        if (showAllAgents) {
          setShowAllAgents(false);
          return;
        }
        const fleetVim = isVimModeEnabled() ? vimMode : undefined;
        if (shouldFleetViewVimHandleEscape(fleetVim, true, dispatchInput)) {
          if (deleteConfirmSessionId || ungroupConfirmSessionId) {
            clearPending();
          }
          dispatchVim.onInput(input, key);
          return;
        }
        if (dispatchInput || dispatchMode === 'bash') {
          runEscClearDraft();
        } else if (deleteConfirmSessionId || ungroupConfirmSessionId) {
          // densable MD.current → NO(null): cancel delete/ungroup arm first.
          clearPending();
        } else {
          handleEscExit();
        }
        return;
      }
      if (key.ctrl && !key.meta && input === 'y' && killedDraftRef.current) {
        // Official 2.1.323 (#2129): ctrl+y restores the last Esc-cleared prompt in dispatch mode too.
        const restored = restoreAgentViewKilledDraft(dispatchInput, killedDraftRef.current);
        setDispatchInput(restored);
        setCursorOffset(restored.length);
        if (info === AGENT_VIEW_RESTORE_HINT) {
          setInfo(null);
        }
        return;
      }
      // Official: empty bash + backspace → exit bash mode (JIy before leftover)
      if (key.backspace && !dispatchInput && dispatchMode === 'bash') {
        setDispatchMode('prompt');
        return;
      }
      if (input === 'x' && key.ctrl) {
        runCtrlXConfirmed();
        return;
      }
      // Official dcn: empty prompt + "!" → bash mode (`vgn()&&!simpleView`)
      if (
        input === '!' &&
        !key.ctrl &&
        !key.meta &&
        shouldFleetViewEnterBashFromBang(simpleView, dispatchInput, dispatchMode)
      ) {
        setDispatchMode('bash');
        return;
      }
    } else if (key.return && flatRows.length > 0) {
      // Gold Lc @192158881: composed intent/routine/matched → NEW session from
      // the typed prompt (`setQuery("")` after). Never attach an older job.
      const returnAction = decideFleetReturnAction({
        parsed: parsedNav,
        focusedKind: currentRow?.kind,
      });
      if (returnAction === 'dispatch-new') {
        void handleDispatch(isFleetDispatchAndOpenKey(key) && canDispatchAndOpen);
        return;
      }
      if (returnAction === 'none') {
        return;
      }
      if (currentRow?.kind === 'fold') {
        // Official fold expand: show all completed / earlier rows.
        if (currentRow.group === 'earlier') {
          setEarlierExpanded(true);
          setFoldedGroups(s => {
            const n = new Set(s);
            n.delete('earlier');
            return n;
          });
        } else {
          setDoneCapExpanded(true);
        }
        return;
      }
      if (currentRow?.kind === 'header') {
        if (currentRow.group === 'earlier' && !earlierExpanded) {
          // First enter on Earlier expands the soft-archive fold.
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
          if (n.has(currentRow.group)) n.delete(currentRow.group);
          else n.add(currentRow.group);
          return n;
        });
        return;
      }
      if (currentRow?.kind === 'newsession') {
        void openNewSessionRow(fleetNewSessionRowOrigin(currentRow, getCwd()));
        return;
      }
      const session = getSelectedSession();
      if (session) {
        const short = session.short ?? session.sessionId?.slice(0, 8) ?? '';
        void checkAndAttach(short, session, onAction, setError);
      }
      return;
    } else if (input === ' ' && sessions.length > 0) {
      // Space to reply (for blocked sessions)
      const session = getSelectedSession();
      if (session && deriveBand(session) === 'blocked') {
        clearPending();
        setViewMode('reply');
        setReplyInput('');
      }
      return;
    } else if (input === 'x' && key.ctrl) {
      runCtrlXConfirmed();
      return;
    } else if (input === 'a' && !key.ctrl && !key.meta && sessions.length > 0) {
      // Soft-archive / unarchive (local product surface for official archive)
      const session = getSelectedSession();
      if (!session) return;
      clearPending();
      if (session.archived) void handleUnarchive();
      else void handleArchive();
      return;
    } else if (input === 'f') {
      setFoldedGroups(s => {
        const n = new Set(s);
        if (n.has('done')) n.delete('done');
        else n.add('done');
        return n;
      });
      // Collapsing done resets doneCap expand so re-open still folds.
      setDoneCapExpanded(false);
      return;
    } else if (key.escape) {
      // Official JIy Esc is unified (no list/dispatch split). p = editor active.
      if (showAllAgents) {
        setShowAllAgents(false);
        return;
      }
      const fleetVim = isVimModeEnabled() ? vimMode : undefined;
      if (shouldFleetViewVimHandleEscape(fleetVim, true, dispatchInput)) {
        if (deleteConfirmSessionId || ungroupConfirmSessionId) {
          clearPending();
        }
        dispatchVim.onInput(input, key);
        return;
      }
      if (dispatchInput || dispatchMode === 'bash') {
        // Official 2.1.323 (#2129): in full view with a non-filter prompt, Esc
        // requires a second press to clear (saving to kill buffer for ctrl+y).
        runEscClearDraft();
      } else if (deleteConfirmSessionId || ungroupConfirmSessionId) {
        clearPending();
      } else {
        handleEscExit();
      }
      return;
    } else if (key.ctrl && !key.meta && input === 'y' && killedDraftRef.current) {
      // Official 2.1.323 (#2129): ctrl+y restores the last Esc-cleared prompt.
      const restored = restoreAgentViewKilledDraft(dispatchInput, killedDraftRef.current);
      setDispatchInput(restored);
      setCursorOffset(restored.length);
      if (info === AGENT_VIEW_RESTORE_HINT) {
        setInfo(null);
      }
      return;
    } else if (
      input === '!' &&
      !key.ctrl &&
      !key.meta &&
      shouldFleetViewEnterBashFromBang(simpleView, dispatchInput, dispatchMode)
    ) {
      // Official: "!" from list enters bash — not in simpleView
      clearPending();
      setFocusArea('dispatch');
      setDispatchMode('bash');
      setDispatchInput('');
      setCursorOffset(0);
      return;
    }

    // Official JIy: simpleView && !preview && renaming==null → q/l then skip leftover.
    // Rename/reply/group already returned — Y===null analog is false here.
    if (shouldFleetViewSimpleViewSkipLeftover(simpleView, false, false)) {
      if (input === 'q' && !key.ctrl && !key.meta) {
        handleCtrlCDoublePress();
      }
      if (input === 'l' && !key.ctrl && !key.meta && !hasCredentials) {
        onAction?.({ type: 'login' });
      }
      return;
    }

    // Official leftover OOs: !simpleView → LOs → gOs `[Image #N] `.
    if (isFleetImagePasteKey(input, key, getPlatform()) && !simpleView) {
      clearPending();
      void getImageFromClipboard()
        .then(img => {
          if (!img) {
            setError(FLEET_CLIPBOARD_IMAGE_NOT_FOUND);
            return;
          }
          const id = pasteIdRef.current++;
          imagePastesRef.current[id] = {
            type: 'image',
            content: img.base64,
            mediaType: img.mediaType,
          };
          const ph = `${formatFleetImagePlaceholder(id)} `;
          const at = cursorOffsetRef.current;
          setDispatchInput(v => v.slice(0, at) + ph + v.slice(at));
          setCursorOffset(at + ph.length);
          setError(null);
        })
        .catch(() => {
          setError(FLEET_CLIPBOARD_IMAGE_READ_FAILED);
        });
      return;
    }

    // Official leftover: empty bash + backspace → prompt (before u(t)).
    if (key.backspace && !dispatchInput && dispatchMode === 'bash') {
      setDispatchMode('prompt');
      return;
    }

    // Official paste map — leftover, not dispatch-focus only.
    if (input && !key.ctrl && !key.meta && input.length > 1) {
      const normalized = input.replace(/\r\n|\r/g, '\n');
      const nl = countNewlines(normalized);
      const at = cursorOffsetRef.current;
      if (normalized.length > FLEET_PASTE_CHAR_THRESHOLD || nl > 2) {
        const id = pasteIdRef.current++;
        pastesRef.current[id] = normalized;
        const ph = formatPastedTextPlaceholder(id, nl);
        setDispatchInput(v => v.slice(0, at) + ph + v.slice(at));
        setCursorOffset(at + ph.length);
        return;
      }
      setDispatchInput(v => v.slice(0, at) + normalized + v.slice(at));
      setCursorOffset(at + normalized.length);
      return;
    }

    // Official leftover u(t) — always GP. No focusArea gate.
    dispatchVim.onInput(input, key);
  });
}

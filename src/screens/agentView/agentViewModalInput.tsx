import type { Key } from '@anthropic/ink';
import type { SessionEntry } from '../../cli/bg/engine.js';
import type { BgJobState } from '../../daemon/jobState.js';
import {
  deriveBand,
  isFleetDispatchNewlineKey,
  isSessionWaitingOnPermission,
  shouldBlockPeekReplyForPermission,
} from '../fleetView/helpers.js';
import { sendReplyToSession } from './helpers.js';
import type { AgentViewAction, ResumePickerState, SettingPickerState, ViewMode } from './types.js';

export type ModalInputContext = {
  resumePicker: ResumePickerState | null;
  setResumePicker: React.Dispatch<React.SetStateAction<ResumePickerState | null>>;
  resumePickerGenRef: React.MutableRefObject<number>;
  resumePastAsBackground: (sessionId: string, title: string) => Promise<void>;
  settingPicker: SettingPickerState | null;
  setSettingPicker: React.Dispatch<React.SetStateAction<SettingPickerState | null>>;
  setSessionModel: React.Dispatch<React.SetStateAction<string | undefined>>;
  setSessionEffort: React.Dispatch<React.SetStateAction<string | undefined>>;
  setSessionFastMode: React.Dispatch<React.SetStateAction<boolean | undefined>>;
  setInfo: React.Dispatch<React.SetStateAction<string | null>>;
  setError: React.Dispatch<React.SetStateAction<string | null>>;
  previewOpen: boolean;
  setPreviewOpen: React.Dispatch<React.SetStateAction<boolean>>;
  selectedSession: SessionEntry | undefined;
  jobStatesBySessionId: ReadonlyMap<string, BgJobState>;
  deleteConfirmSessionId: string | null;
  clearDeleteArm: () => void;
  armDeleteConfirm: (sessionId: string, opts?: { justKilled?: boolean; ungroup?: boolean }) => void;
  handleDelete: () => Promise<void>;
  handleStopThenArmDelete: (session: SessionEntry) => Promise<void>;
  peekReplyInput: string;
  setPeekReplyInput: React.Dispatch<React.SetStateAction<string>>;
  peekReplyCursor: number;
  setPeekReplyCursor: React.Dispatch<React.SetStateAction<number>>;
  peekMode: 'prompt' | 'bash';
  setPeekMode: React.Dispatch<React.SetStateAction<'prompt' | 'bash'>>;
  setPeekReplyError: React.Dispatch<React.SetStateAction<string | null>>;
  peekReplyDraftsRef: React.MutableRefObject<Record<string, string>>;
  peekSendingRef: React.MutableRefObject<boolean>;
  checkAndAttach: (
    short: string,
    session: SessionEntry,
    onActionCb: ((action: AgentViewAction) => void) | undefined,
    setErr: (msg: string | null) => void,
    trigger?: 'enter' | 'esc' | 'click',
  ) => Promise<void>;
  onAction?: (action: AgentViewAction) => void;
  viewMode: ViewMode;
  setViewMode: React.Dispatch<React.SetStateAction<ViewMode>>;
  groupValue: string;
  setGroupValue: React.Dispatch<React.SetStateAction<string>>;
  groupCursor: number;
  setGroupCursor: React.Dispatch<React.SetStateAction<number>>;
  groupPristine: boolean;
  setGroupPristine: React.Dispatch<React.SetStateAction<boolean>>;
  groupPickIdx: number;
  setGroupPickIdx: React.Dispatch<React.SetStateAction<number>>;
  matchingGroupSuggestions: string[];
  handleGroupConfirm: () => Promise<void>;
  renameValue: string;
  setRenameValue: React.Dispatch<React.SetStateAction<string>>;
  renameCursor: number;
  setRenameCursor: React.Dispatch<React.SetStateAction<number>>;
  handleRenameConfirm: () => Promise<void>;
  replyInput: string;
  setReplyInput: React.Dispatch<React.SetStateAction<string>>;
  getSelectedSession: () => SessionEntry | undefined;
  voiceEnabled: boolean;
  voice: { state: string; handleKeyEvent: () => void };
};

export function handleResumePickerInput(input: string, key: Key, ctx: ModalInputContext): boolean {
  const { resumePicker, setResumePicker, resumePickerGenRef, resumePastAsBackground } = ctx;
  if (!resumePicker) return false;
  if (key.escape || (key.ctrl && input === 'c') || key.meta) {
    resumePickerGenRef.current += 1;
    setResumePicker(null);
    return true;
  }
  const entries = resumePicker.entries;
  if (entries && entries.length > 0) {
    if (key.upArrow || (key.ctrl && input === 'p')) {
      setResumePicker(p =>
        p
          ? {
              ...p,
              selected: Math.max(0, p.selected - 1),
            }
          : p,
      );
      return true;
    }
    if (key.downArrow || (key.ctrl && input === 'n')) {
      setResumePicker(p =>
        p
          ? {
              ...p,
              selected: Math.min((p.entries?.length ?? 1) - 1, p.selected + 1),
            }
          : p,
      );
      return true;
    }
    if (key.return) {
      const pick = entries[resumePicker.selected];
      if (pick) void resumePastAsBackground(pick.sessionId, pick.title);
      return true;
    }
  }
  return true;
}

export function handleSettingPickerInput(input: string, key: Key, ctx: ModalInputContext): boolean {
  const { settingPicker, setSettingPicker, setSessionModel, setSessionEffort, setSessionFastMode, setInfo } = ctx;
  if (!settingPicker) return false;
  if (key.escape || (key.ctrl && input === 'c') || key.meta) {
    setSettingPicker(null);
    return true;
  }
  if (key.upArrow || (key.ctrl && input === 'p')) {
    setSettingPicker(p => (p ? { ...p, selected: Math.max(0, p.selected - 1) } : p));
    return true;
  }
  if (key.downArrow || (key.ctrl && input === 'n')) {
    setSettingPicker(p => (p ? { ...p, selected: Math.min(p.options.length - 1, p.selected + 1) } : p));
    return true;
  }
  if (key.return) {
    const picked = settingPicker.options[settingPicker.selected];
    const which = settingPicker.setting;
    setSettingPicker(null);
    if (picked) {
      if (which === 'model') {
        setSessionModel(picked.value === 'default' ? undefined : picked.value);
        setInfo(
          picked.value === 'default'
            ? 'Model for new sessions reset to default'
            : `Model set to ${picked.value} for new sessions from this window (not saved)`,
        );
      } else if (which === 'effort') {
        setSessionEffort(picked.value === 'default' ? undefined : picked.value);
        setInfo(
          picked.value === 'default'
            ? 'Effort for new sessions reset to the default'
            : `Effort set to ${picked.value} for new sessions from this window (not saved)`,
        );
      } else {
        setSessionFastMode(picked.value === 'default' ? undefined : picked.value === 'on');
        setInfo(
          picked.value === 'default'
            ? 'Fast mode for new sessions reset to default'
            : `Fast mode ${picked.value} for new sessions from this window (not saved)${picked.value === 'on' ? '. It draws from usage credits at a higher rate.' : ''}`,
        );
      }
    }
    return true;
  }
  return true;
}

/** Official Il (@197656620) peek panel input handling */
export function handlePeekPanelInput(input: string, key: Key, ctx: ModalInputContext): boolean {
  const {
    previewOpen,
    setPreviewOpen,
    selectedSession,
    jobStatesBySessionId,
    deleteConfirmSessionId,
    clearDeleteArm,
    armDeleteConfirm,
    handleDelete,
    handleStopThenArmDelete,
    peekReplyInput,
    setPeekReplyInput,
    peekReplyCursor,
    setPeekReplyCursor,
    peekMode,
    setPeekMode,
    setPeekReplyError,
    peekReplyDraftsRef,
    peekSendingRef,
    checkAndAttach,
    onAction,
    setError,
  } = ctx;
  if (!previewOpen) return false;
  if (input === 'x' && key.ctrl && selectedSession) {
    if (deleteConfirmSessionId === selectedSession.sessionId) {
      clearDeleteArm();
      setPreviewOpen(false);
      void handleDelete();
    } else {
      const band = deriveBand(selectedSession);
      if (band === 'blocked' || band === 'active') {
        void handleStopThenArmDelete(selectedSession);
      } else {
        armDeleteConfirm(selectedSession.sessionId);
      }
    }
    return true;
  }
  if (isFleetDispatchNewlineKey(key, input)) {
    setPeekReplyInput(v => v.slice(0, peekReplyCursor) + '\n' + v.slice(peekReplyCursor));
    setPeekReplyCursor(c => c + 1);
    return true;
  }
  if (key.return && selectedSession) {
    const trimmed = peekReplyInput.trim();
    const selectedJobState = jobStatesBySessionId.get(selectedSession.sessionId);
    const selectedNeeds = (selectedJobState?.needs ?? selectedSession.waitingFor ?? '').trim() || undefined;
    const selectedHasQuestions = Boolean(
      (selectedJobState?.tempo === 'blocked' || deriveBand(selectedSession) === 'blocked') &&
        selectedJobState?.block?.questions?.length,
    );
    const waitingOnPermission = isSessionWaitingOnPermission({
      status: selectedSession.status,
      backend: selectedSession.backend,
      tempo: selectedJobState?.tempo ?? selectedSession.tempo,
      daemonState: selectedSession.daemonState,
      needs: selectedNeeds,
      hasQuestions: selectedHasQuestions,
    });
    // Official #1762: keep typed reply in the box when waiting on a permission
    // prompt (unless sending /stop in prompt mode); FleetPeekPanel shows
    // "esc then enter to open and answer".
    if (
      shouldBlockPeekReplyForPermission({
        waitingOnPermission,
        replyInput: peekReplyInput,
        peekMode,
      })
    ) {
      return true;
    }
    if (!trimmed && peekMode === 'prompt') {
      setPreviewOpen(false);
      const short = selectedSession.short ?? selectedSession.sessionId?.slice(0, 8) ?? '';
      void checkAndAttach(short, selectedSession, onAction, setError);
      return true;
    }
    if (trimmed && !peekSendingRef.current) {
      const payload = peekMode === 'bash' ? `!${trimmed}` : trimmed;
      const targetSession = selectedSession;
      const draftKey = targetSession.short ?? targetSession.sessionId ?? '';
      peekSendingRef.current = true;
      setPeekReplyError(null);
      void (async () => {
        try {
          const res = await sendReplyToSession(targetSession, payload);
          if (res.ok) {
            delete peekReplyDraftsRef.current[draftKey];
            setPeekReplyInput('');
            setPeekReplyCursor(0);
            setPeekMode('prompt');
            setPreviewOpen(false);
          } else {
            setPeekReplyError(res.error);
          }
        } finally {
          peekSendingRef.current = false;
        }
      })();
    }
    return true;
  }
  const peekJobState = selectedSession ? jobStatesBySessionId.get(selectedSession.sessionId) : undefined;
  const peekQuestions =
    selectedSession &&
    (peekJobState?.tempo === 'blocked' || deriveBand(selectedSession) === 'blocked') &&
    peekJobState?.block?.questions?.length
      ? peekJobState.block.questions
      : undefined;
  const peekSuggested =
    selectedSession &&
    (peekJobState?.tempo === 'blocked' || deriveBand(selectedSession) === 'blocked') &&
    !peekQuestions &&
    peekJobState?.suggestedReply
      ? peekJobState.suggestedReply.replace(/\s+/g, ' ').trim() || undefined
      : undefined;

  if (peekMode === 'prompt' && !peekReplyInput) {
    if (input === ' ' && !key.ctrl && !key.meta) {
      setPreviewOpen(false);
      return true;
    }
    if (key.rightArrow && !key.shift && selectedSession) {
      setPreviewOpen(false);
      const short = selectedSession.short ?? selectedSession.sessionId?.slice(0, 8) ?? '';
      void checkAndAttach(short, selectedSession, onAction, setError);
      return true;
    }
    if (key.tab && peekSuggested) {
      setPeekReplyInput(peekSuggested);
      setPeekReplyCursor(peekSuggested.length);
      return true;
    }
    if (input === '!' && !key.ctrl && !key.meta) {
      setPeekMode('bash');
      return true;
    }
    if (input >= '1' && input <= '9' && !key.ctrl && !key.meta && peekQuestions?.[0]) {
      const picked = peekQuestions[0].options[Number(input) - 1]?.label.replace(/\s+/g, ' ').trim();
      if (picked) {
        setPeekReplyInput(picked);
        setPeekReplyCursor(picked.length);
        return true;
      }
    }
  } else if (peekMode === 'bash' && !peekReplyInput && key.backspace) {
    setPeekMode('prompt');
    return true;
  }

  if (key.leftArrow) {
    setPeekReplyCursor(c => Math.max(0, c - 1));
    return true;
  }
  if (key.rightArrow) {
    setPeekReplyCursor(c => Math.min(peekReplyInput.length, c + 1));
    return true;
  }
  if (key.home || (key.ctrl && input === 'a')) {
    setPeekReplyCursor(0);
    return true;
  }
  if (key.end || (key.ctrl && input === 'e')) {
    setPeekReplyCursor(peekReplyInput.length);
    return true;
  }
  if (key.backspace) {
    if (peekReplyCursor > 0) {
      setPeekReplyInput(v => v.slice(0, peekReplyCursor - 1) + v.slice(peekReplyCursor));
      setPeekReplyCursor(c => Math.max(0, c - 1));
    }
    return true;
  }
  if (key.delete) {
    setPeekReplyInput(v => v.slice(0, peekReplyCursor) + v.slice(peekReplyCursor + 1));
    return true;
  }
  if (input && !key.ctrl && !key.meta) {
    const clean = input.replace(/\r\n|\r/g, '\n');
    setPeekReplyInput(v => v.slice(0, peekReplyCursor) + clean + v.slice(peekReplyCursor));
    setPeekReplyCursor(c => c + clean.length);
  }
  return true;
}

/** Group assign mode (official ct.kind === 'assign', inline inside detail cell) */
export function handleGroupEditInput(input: string, key: Key, ctx: ModalInputContext): boolean {
  const {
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
    handleGroupConfirm,
  } = ctx;
  if (viewMode !== 'group') return false;
  if (key.escape) {
    setViewMode('list');
    setGroupValue('');
    setGroupCursor(0);
    setGroupPristine(false);
    setGroupPickIdx(-1);
    return true;
  }
  if (key.return) {
    void handleGroupConfirm();
    return true;
  }
  if (groupPristine) {
    if (key.backspace || key.delete || (key.ctrl && (input === 'u' || input === 'w' || input === 'k'))) {
      setGroupValue('');
      setGroupCursor(0);
      setGroupPristine(false);
      return true;
    }
    if (key.leftArrow || key.rightArrow || key.home || key.end) {
      setGroupPristine(false);
      if (key.leftArrow || key.home) setGroupCursor(0);
      else setGroupCursor(groupValue.length);
      return true;
    }
    if (input && !key.ctrl && !key.meta && !key.tab && !key.upArrow && !key.downArrow) {
      setGroupValue(input);
      setGroupCursor(input.length);
      setGroupPristine(false);
      return true;
    }
    return true;
  }
  if (key.downArrow) {
    if (matchingGroupSuggestions.length > 0) {
      setGroupPickIdx(i => Math.min(i + 1, matchingGroupSuggestions.length - 1));
    }
    return true;
  }
  if (key.upArrow) {
    setGroupPickIdx(i => Math.max(i - 1, -1));
    return true;
  }
  if (key.leftArrow && groupPickIdx >= 0) {
    setGroupPickIdx(-1);
    return true;
  }
  if (key.tab) {
    const picked = matchingGroupSuggestions[Math.max(groupPickIdx, 0)];
    if (picked !== undefined) {
      setGroupValue(picked);
      setGroupCursor(picked.length);
      setGroupPickIdx(-1);
    }
    return true;
  }
  if (key.leftArrow) {
    setGroupCursor(c => Math.max(0, c - 1));
    return true;
  }
  if (key.rightArrow) {
    setGroupCursor(c => Math.min(groupValue.length, c + 1));
    return true;
  }
  if (key.home || (key.ctrl && input === 'a')) {
    setGroupCursor(0);
    return true;
  }
  if (key.end || (key.ctrl && input === 'e')) {
    setGroupCursor(groupValue.length);
    return true;
  }
  if (key.backspace) {
    setGroupPickIdx(-1);
    if (groupCursor > 0) {
      setGroupValue(v => v.slice(0, groupCursor - 1) + v.slice(groupCursor));
      setGroupCursor(c => Math.max(0, c - 1));
    }
    return true;
  }
  if (key.delete) {
    setGroupPickIdx(-1);
    setGroupValue(v => v.slice(0, groupCursor) + v.slice(groupCursor + 1));
    return true;
  }
  if (input && !key.ctrl && !key.meta) {
    setGroupPickIdx(-1);
    setGroupValue(v => v.slice(0, groupCursor) + input + v.slice(groupCursor));
    setGroupCursor(c => c + input.length);
    return true;
  }
  return true;
}

/** Rename mode (inline inside label cell) */
export function handleRenameEditInput(input: string, key: Key, ctx: ModalInputContext): boolean {
  const { viewMode, setViewMode, renameValue, setRenameValue, renameCursor, setRenameCursor, handleRenameConfirm } =
    ctx;
  if (viewMode !== 'rename') return false;
  if (key.escape) {
    setViewMode('list');
    return true;
  }
  if (key.return) {
    void handleRenameConfirm();
    return true;
  }
  if (key.upArrow || key.downArrow) {
    return true;
  }
  if (key.leftArrow) {
    setRenameCursor(c => Math.max(0, c - 1));
    return true;
  }
  if (key.rightArrow) {
    setRenameCursor(c => Math.min(renameValue.length, c + 1));
    return true;
  }
  if (key.home || (key.ctrl && input === 'a')) {
    setRenameCursor(0);
    return true;
  }
  if (key.end || (key.ctrl && input === 'e')) {
    setRenameCursor(renameValue.length);
    return true;
  }
  if (key.backspace) {
    if (renameCursor > 0) {
      setRenameValue(v => v.slice(0, renameCursor - 1) + v.slice(renameCursor));
      setRenameCursor(c => Math.max(0, c - 1));
    }
    return true;
  }
  if (key.delete) {
    setRenameValue(v => v.slice(0, renameCursor) + v.slice(renameCursor + 1));
    return true;
  }
  if (input && !key.ctrl && !key.meta) {
    setRenameValue(v => v.slice(0, renameCursor) + input + v.slice(renameCursor));
    setRenameCursor(c => c + input.length);
    return true;
  }
  return true;
}

/** Reply mode (for blocked sessions) */
export function handleReplyModeInput(input: string, key: Key, ctx: ModalInputContext): boolean {
  const { viewMode, setViewMode, replyInput, setReplyInput, getSelectedSession, setError, voiceEnabled, voice } = ctx;
  if (viewMode !== 'reply') return false;
  if (key.escape) {
    setViewMode('list');
    return true;
  }
  if (key.return && replyInput.trim()) {
    const text = replyInput.trim();
    void (async () => {
      const result = await sendReplyToSession(getSelectedSession(), text);
      if (result.ok) {
        setReplyInput('');
        setError(null);
        setViewMode('list');
      } else {
        // Keep reply draft so the user can retry or attach instead.
        setError(result.error);
      }
    })();
    return true;
  }
  if (key.backspace || key.delete) {
    setReplyInput(v => v.slice(0, -1));
    return true;
  }
  // Voice: hold space to record (when voice is enabled)
  if (input === ' ' && voiceEnabled && voice.state !== 'idle') {
    voice.handleKeyEvent();
    return true;
  }
  if (input === ' ' && voiceEnabled) {
    voice.handleKeyEvent();
    return true;
  }
  if (input && !key.ctrl && !key.meta) {
    setReplyInput(v => v + input);
    return true;
  }
  return true;
}

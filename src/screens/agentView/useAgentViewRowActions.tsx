import { useCallback } from 'react';
import type { SessionEntry } from '../../cli/bg/engine.js';
import { deleteJob, formatKeptWorktreeReason, type DeleteJobResult } from '../../daemon/deleteJob.js';
import { patchBgJobState } from '../../daemon/jobState.js';
import { killJobConfirmed } from '../../daemon/xyrRespawn.js';
import { patchSessionByPid } from '../../utils/concurrentSessions.js';
import { saveGlobalConfig } from '../../utils/config.js';
import { logError } from '../../utils/log.js';
import { noteDeleteRefusal } from '../fleetView/fhFields.js';
import { normalizeFleetGroupName, planFleetReorder } from '../fleetView/helpers.js';
import { pinnedSessionKey, RESERVED_GROUP_NAMES, UNGROUPED_LABEL } from './helpers.js';
import type { GroupMode, UseAgentViewActionsParams } from './types.js';

export function useAgentViewRowActions(p: UseAgentViewActionsParams) {
  const {
    setSessions,
    mainSessions,
    flatRows,
    selectedIndex,
    setSelectedIndex,
    setMouseSelectedIndex,
    simpleView,
    groupMode,
    setGroupMode,
    setDoneCapExpanded,
    setError,
    setInfo,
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
    setDeleteConfirmSessionId,
    setUngroupConfirmSessionId,
    deletedJobIdsRef,
    escCancelledDeleteIdsRef,
    deleteArmIdRef,
    clearDeleteArm,
    armDeleteConfirm,
    tombstoneJob,
    setDeleteRefusals,
    refresh,
    remoteJobOf,
    stopRemote,
    archiveRemote,
    pinnedSessionsRef,
    userRemovedPinnedRef,
    markUserRemovedPinned,
  } = p;

  /** Resolve the currently selected job from flatRows at call time (not a stale closure). */
  const getSelectedSession = useCallback((): SessionEntry | undefined => {
    const row = flatRows[selectedIndex];
    return row?.kind === 'job' || row?.kind === 'earlier' ? row.session : undefined;
  }, [flatRows, selectedIndex]);

  const handlePin = useCallback(async () => {
    const session = getSelectedSession();
    if (!session) return;
    const short = session.short ?? session.sessionId?.slice(0, 8) ?? '';
    if (!short) return;
    // Toggle pin in pins.json (official: LH7 writes array of short IDs)
    try {
      const { join } = await import('path');
      const { readFile, writeFile, mkdir } = await import('fs/promises');
      const { getClaudeConfigHomeDir } = await import('../../utils/envUtils.js');
      const configHome = getClaudeConfigHomeDir();
      const pinsPath = join(configHome, 'pins.json');
      let pins: string[] = [];
      try {
        const raw = await readFile(pinsPath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) pins = parsed.filter((s: unknown) => typeof s === 'string');
      } catch {
        // Missing or unreadable pins.json starts from an empty pin list.
      }
      if (pins.includes(short)) {
        pins = pins.filter(s => s !== short);
      } else {
        pins.push(short);
      }
      await mkdir(configHome, { recursive: true });
      await writeFile(pinsPath, JSON.stringify(pins, null, 2));
    } catch (err) {
      logError(err);
      setError(
        `Couldn't ${session.pinned ? 'unpin' : 'pin'} \u2014 ${err instanceof Error ? err.message : String(err)}`,
      );
      await refresh();
      return;
    }
    // Also patch job state for immediate UI update
    if (session.pinned) {
      const key = pinnedSessionKey(session);
      if (key) pinnedSessionsRef.current.delete(key);
    } else {
      userRemovedPinnedRef.current.delete(short);
      if (session.sessionId) userRemovedPinnedRef.current.delete(session.sessionId);
    }
    patchBgJobState(short, { pinned: !session.pinned });
    setError(null);
    await refresh();
  }, [getSelectedSession, refresh, pinnedSessionsRef, userRemovedPinnedRef, setError]);

  const handleRenameStart = useCallback(() => {
    const session = getSelectedSession();
    if (!session) return;
    const initial = session.name ?? '';
    setRenameValue(initial);
    setRenameCursor(initial.length);
    setViewMode('rename');
  }, [getSelectedSession, setRenameValue, setRenameCursor, setViewMode]);

  const handleRenameConfirm = useCallback(async () => {
    const session = getSelectedSession();
    if (!session) return;
    const newName = renameValue.trim();
    if (newName) {
      const short = session.short ?? session.sessionId?.slice(0, 8) ?? '';
      if (short) {
        patchBgJobState(short, { name: newName, nameSource: 'user' });
      }
      if (session.pid > 0) {
        await patchSessionByPid(session.pid, { name: newName });
      }
    }
    setViewMode('list');
    await refresh();
  }, [getSelectedSession, renameValue, refresh, setViewMode]);

  /**
   * densable FSS delete: optimistic filter via r(..., o.id); C2e force;
   * finally always releases tombstone then refresh (e()).
   */
  const handleDelete = useCallback(async () => {
    const session = getSelectedSession();
    if (!session) return;
    const short = session.short ?? session.sessionId?.slice(0, 8);
    if (!short) return;
    markUserRemovedPinned(session);
    clearDeleteArm();
    const releaseTombstone = tombstoneJob(session);
    // Official cp: noteDeleteRefusal(id, null) at delete start.
    setDeleteRefusals(prev => noteDeleteRefusal(prev, short, null));
    // densable optimistic remove from list while delete runs
    setSessions(prev =>
      prev.filter(s => {
        const sShort = s.short ?? s.sessionId?.slice(0, 8) ?? '';
        return sShort !== short && s.sessionId !== session.sessionId;
      }),
    );
    let result: DeleteJobResult | undefined;
    try {
      result = await deleteJob(short, { force: true });
      if (!result.removed && !result.keptWorktree) {
        const reason = result.error ?? 'worker may still be running';
        setDeleteRefusals(prev => noteDeleteRefusal(prev, short, reason));
        throw new Error(reason);
      }
    } catch (err) {
      setError(`Couldn't remove from the list \u2014 ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      // densable finally: i?.() release wL, then e() refresh
      releaseTombstone();
      await refresh();
    }
    if (!result) return;
    if (result.removed) {
      if (result.leftWorktreeDir) {
        // Official 2.1.323 (#2191): match `claude rm` wording ("removed from the list"; conversation kept).
        setError(
          `Worktree directory left at ${result.leftWorktreeDir} \u2014 git no longer recognized it; the session was removed from the list (conversation kept; \`claude --resume\` lists it)`,
        );
      } else {
        setError(null);
        setInfo(`Session ${short} removed from the list (conversation kept; \`claude --resume\` lists it)`);
      }
      return;
    }
    if (result.keptWorktree) {
      const phrase = formatKeptWorktreeReason(result.keptReason, result.keptErrorSummary);
      // Official cp: noteDeleteRefusal(id, `worktree ${K}`).
      setDeleteRefusals(prev => noteDeleteRefusal(prev, short, `worktree ${phrase}`));
      setError(`Worktree kept at ${result.keptWorktree} \u2014 ${phrase}; the session was not removed from the list`);
    }
  }, [
    getSelectedSession,
    refresh,
    clearDeleteArm,
    tombstoneJob,
    markUserRemovedPinned,
    setDeleteRefusals,
    setSessions,
    setError,
    setInfo,
  ]);

  /**
   * densable FSS stop then cO(id, justKilled=true): first Ctrl+X on active/blocked.
   * Stop failure re-arms without justKilled unless Esc cancelled (bte).
   */
  const handleStopThenArmDelete = useCallback(
    async (session: SessionEntry) => {
      if (session.backend === 'remote') {
        const job = remoteJobOf(session);
        if (!job) return;
        try {
          await stopRemote(job);
        } catch (err) {
          setError(`Couldn't stop \u2014 ${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      }
      const short = session.short ?? session.sessionId?.slice(0, 8);
      if (!short) return;
      armDeleteConfirm(session.sessionId, { justKilled: true });
      // Optimistic UI: mark stopped like densable state patch
      const nowIso = new Date().toISOString();
      setSessions(prev =>
        prev.map(s => {
          if (s.sessionId !== session.sessionId && (s.short ?? '') !== short) {
            return s;
          }
          return {
            ...s,
            status: 'stopped',
            lastMessage: 'stopped',
            updatedAt: Date.now(),
          };
        }),
      );
      try {
        const kill = await killJobConfirmed(short, { force: true });
        if (!kill.confirmed) {
          throw new Error(kill.error ?? 'worker may still be running');
        }
        patchBgJobState(short, {
          state: 'stopped',
          detail: 'stopped',
          tempo: 'idle',
          updatedAt: nowIso,
        });
      } catch (err) {
        // densable: !wL && still listed && (Pk null|same id) && !bte → re-arm justKilled:false
        if (
          !deletedJobIdsRef.current.has(short) &&
          !escCancelledDeleteIdsRef.current.has(session.sessionId) &&
          (deleteArmIdRef.current === null || deleteArmIdRef.current === session.sessionId)
        ) {
          armDeleteConfirm(session.sessionId, { justKilled: false });
        }
        setError(`Couldn't stop \u2014 ${err instanceof Error ? err.message : String(err)}`);
        await refresh();
      }
    },
    [
      armDeleteConfirm,
      refresh,
      remoteJobOf,
      stopRemote,
      setError,
      setSessions,
      deletedJobIdsRef,
      escCancelledDeleteIdsRef,
      deleteArmIdRef,
    ],
  );

  const handleGroupStart = useCallback(() => {
    const session = getSelectedSession();
    if (!session) return;
    const initial = session.group ?? '';
    setGroupValue(initial);
    setGroupCursor(initial.length);
    setGroupPristine(Boolean(initial));
    setGroupPickIdx(-1);
    setViewMode('group');
  }, [getSelectedSession, setGroupValue, setGroupCursor, setGroupPristine, setGroupPickIdx, setViewMode]);

  const handleGroupConfirm = useCallback(async () => {
    const session = getSelectedSession();
    if (!session) return;
    const short = session.short ?? session.sessionId?.slice(0, 8) ?? '';
    if (!short) return;
    const picked = groupPickIdx >= 0 ? matchingGroupSuggestions[groupPickIdx] : undefined;
    const candidate = picked ?? groupValue;
    if (candidate.trim() && RESERVED_GROUP_NAMES.has(candidate.trim().toLowerCase())) {
      return;
    }
    const next = normalizeFleetGroupName(candidate);
    patchBgJobState(short, { group: next });
    setViewMode('list');
    setGroupValue('');
    setGroupCursor(0);
    setGroupPristine(false);
    setGroupPickIdx(-1);
    await refresh();
  }, [
    getSelectedSession,
    groupPickIdx,
    matchingGroupSuggestions,
    groupValue,
    refresh,
    setViewMode,
    setGroupValue,
    setGroupCursor,
    setGroupPristine,
    setGroupPickIdx,
  ]);

  const handleUngroup = useCallback(async () => {
    const session = getSelectedSession();
    if (!session) return;
    const short = session.short ?? session.sessionId?.slice(0, 8) ?? '';
    if (!short) return;
    patchBgJobState(short, { group: undefined });
    setUngroupConfirmSessionId(null);
    await refresh();
  }, [getSelectedSession, refresh, setUngroupConfirmSessionId]);

  /** Official Lyt — clear custom group on every daemon job in the named group. */
  const handleUngroupAll = useCallback(
    async (groupName: string) => {
      const members = mainSessions.filter(s => (s.group?.trim() || UNGROUPED_LABEL) === groupName);
      for (const session of members) {
        const short = session.short ?? session.sessionId?.slice(0, 8) ?? '';
        if (!short) continue;
        patchBgJobState(short, { group: undefined });
      }
      setUngroupConfirmSessionId(null);
      await refresh();
    },
    [mainSessions, refresh, setUngroupConfirmSessionId],
  );

  const handleArchive = useCallback(async () => {
    const session = getSelectedSession();
    if (!session) return;
    if (session.backend === 'remote') {
      const job = remoteJobOf(session);
      if (!job) return;
      try {
        await archiveRemote(job);
      } catch (err) {
        setError(`Couldn't archive \u2014 ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    const short = session.short ?? session.sessionId?.slice(0, 8) ?? '';
    if (!short) return;
    markUserRemovedPinned(session);
    // densable archive also clears pins.json so daemon retire is not blocked
    // by a stale pin entry (state.json alone is not enough — bgWorker reads pins).
    try {
      const { join } = await import('path');
      const { readFile, writeFile, mkdir } = await import('fs/promises');
      const { getClaudeConfigHomeDir } = await import('../../utils/envUtils.js');
      const pinsPath = join(getClaudeConfigHomeDir(), 'pins.json');
      let pins: string[] = [];
      try {
        const raw = await readFile(pinsPath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) pins = parsed.filter((s: unknown) => typeof s === 'string');
      } catch {
        /* missing pins.json ok */
      }
      if (pins.includes(short)) {
        pins = pins.filter(s => s !== short);
        await mkdir(getClaudeConfigHomeDir(), { recursive: true }).catch(() => {});
        await writeFile(pinsPath, JSON.stringify(pins, null, 2));
      }
    } catch {
      /* best-effort pins clear */
    }
    patchBgJobState(short, { archived: true, pinned: false });
    setDeleteConfirmSessionId(null);
    setUngroupConfirmSessionId(null);
    await refresh();
  }, [
    getSelectedSession,
    refresh,
    remoteJobOf,
    archiveRemote,
    markUserRemovedPinned,
    setError,
    setDeleteConfirmSessionId,
    setUngroupConfirmSessionId,
  ]);

  const handleUnarchive = useCallback(async () => {
    const session = getSelectedSession();
    if (!session) return;
    const short = session.short ?? session.sessionId?.slice(0, 8) ?? '';
    if (!short) return;
    patchBgJobState(short, { archived: false });
    await refresh();
  }, [getSelectedSession, refresh]);

  const handleReorder = useCallback(
    async (direction: -1 | 1) => {
      // Official RqA — do not invent reorderIssued.
      const planned = planFleetReorder(flatRows, selectedIndex, direction, {
        simpleView,
        groupMode,
      });
      if (!planned) return;
      setError(null);
      for (const patch of planned.patches) {
        patchBgJobState(patch.short, { [patch.field]: patch.value });
      }
      setSelectedIndex(planned.nextFocusedIdx);
      await refresh();
    },
    [flatRows, selectedIndex, simpleView, groupMode, refresh, setError, setSelectedIndex],
  );

  const cycleGroupMode = useCallback(() => {
    setGroupMode(m => {
      const order: GroupMode[] = ['state', 'directory', 'group'];
      const next = order[(order.indexOf(m) + 1) % order.length] ?? 'state';
      saveGlobalConfig(c => (c.fleetViewGroupMode === next ? c : { ...c, fleetViewGroupMode: next }));
      return next;
    });
    setDoneCapExpanded(false);
    setMouseSelectedIndex(null);
    setSelectedIndex(0);
  }, [setGroupMode, setDoneCapExpanded, setMouseSelectedIndex, setSelectedIndex]);

  return {
    getSelectedSession,
    handlePin,
    handleRenameStart,
    handleRenameConfirm,
    handleDelete,
    handleStopThenArmDelete,
    handleGroupStart,
    handleGroupConfirm,
    handleUngroup,
    handleUngroupAll,
    handleArchive,
    handleUnarchive,
    handleReorder,
    cycleGroupMode,
  };
}

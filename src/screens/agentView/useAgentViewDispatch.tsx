import { randomUUID } from 'crypto';
import { useCallback } from 'react';
import type { SessionEntry } from '../../cli/bg/engine.js';
import { submitDispatch } from '../../daemon/bgManager.js';
import { getJobDirPath, listAllJobs } from '../../daemon/jobState.js';
import { logEvent } from '../../services/analytics/index.js';
import { isCommandEnabled } from '../../types/command.js';
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js';
import { getCwd } from '../../utils/cwd.js';
import { appendFleetPending, mintFleetPending, patchFleetPending, removeFleetPending } from '../fleetView/fhFields.js';
import { relaunchAgentsView } from '../fleetView/fleetDispatchDefaults.js';
import {
  ALREADY_IN_LIST_MESSAGE,
  buildCwdBasenameMap,
  decideFleetOpenGate,
  decideOriginEscAction,
  expandPastedTextRefs,
  FLEET_DEFAULT_TEMPLATE_NAME,
  FLEET_MIN_INTENT_LEN,
  FLEET_NEW_SESSION_PENDING_MSG,
  FLEET_NEW_SESSION_WAIT_MS,
  formatAttachError,
  formatFleetNewSessionThrow,
  isFleetBhSettled,
  isFleetDeadEpochOfferArmed,
  isFleetExecJob,
  isFleetNewSessionSpawnBusy,
  isSessionAlreadyInJobList,
  materializeFleetPastedImages,
  parseDispatch,
  parseFleetPasteRefs,
  terminalHolderOf,
  waitForFleetJobByShort,
} from '../fleetView/helpers.js';
import {
  CLAUDE_AGENTS_RELAUNCH_CHOICES_ENV,
  FLEET_QUIT_TOKENS,
  FLEET_RESTART_OFFER_MSG,
  FLEET_RESTART_STOP_UNCONFIRMED_MSG,
  getAgentViewSessionState,
  getAgentViewStopSlashHint,
  getAgentViewUnavailableSlashHint,
  serializeAgentViewRelaunchChoices,
} from './helpers.js';
import type { AgentViewAction, ResumePickerEntry, UseAgentViewActionsParams } from './types.js';

export function useAgentViewDispatch(p: UseAgentViewActionsParams) {
  const {
    sessions,
    openableJobs,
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
    setPendings,
    refresh,
    enteredViaLeftArrow,
    originSessionId,
    originSessionPresent,
    forceExit,
    onAction,
  } = p;

  const openResumePicker = useCallback(async () => {
    const gen = ++resumePickerGenRef.current;
    setResumePicker({ entries: null, failed: false, selected: 0 });
    setDispatchInput('');
    setCursorOffset(0);
    try {
      // densable fWa(excludeSet, includeBg=true) + soft-deleted/list-hidden:
      // 1) enumerate past project sessions (B7b=200)
      // 2) exclude sessions already in the main (non-archived) Fleet list
      // 3) still include soft-archived / Earlier jobs (deleted from main list)
      const { listSessionsImpl } = await import('../../utils/listSessionsImpl.js');
      if (!mountedRef.current || gen !== resumePickerGenRef.current) return;
      const excludeIds = new Set<string>();
      for (const s of sessions) {
        if (s.archived || !s.sessionId) continue;
        excludeIds.add(s.sessionId);
        excludeIds.add(s.sessionId.slice(0, 8));
        if (s.pid) excludeIds.add(String(s.pid));
      }
      const listed = await listSessionsImpl({
        dir: getCwd(),
        limit: 200,
        includeWorktrees: true,
      });
      if (!mountedRef.current || gen !== resumePickerGenRef.current) return;
      const byId = new Map<string, ResumePickerEntry>();
      for (const s of listed) {
        if (!s.sessionId) continue;
        if (excludeIds.has(s.sessionId) || excludeIds.has(s.sessionId.slice(0, 8))) {
          continue;
        }
        byId.set(s.sessionId, {
          sessionId: s.sessionId,
          title: s.customTitle || s.summary || s.sessionId.slice(0, 8),
          modified: new Date(s.lastModified),
        });
      }
      // Merge soft-archived Fleet jobs (Earlier) — densable "deleted from the list"
      for (const s of sessions) {
        if (!s.archived || !s.sessionId) continue;
        if (byId.has(s.sessionId)) continue;
        byId.set(s.sessionId, {
          sessionId: s.sessionId,
          title: s.name || s.sessionId.slice(0, 8),
          modified: new Date(s.updatedAt || s.startedAt || Date.now()),
        });
      }
      const entries = [...byId.values()].sort((a, b) => b.modified.getTime() - a.modified.getTime());
      if (!mountedRef.current || gen !== resumePickerGenRef.current) return;
      setResumePicker({ entries, failed: false, selected: 0 });
    } catch {
      if (!mountedRef.current || gen !== resumePickerGenRef.current) return;
      setResumePicker({ entries: [], failed: true, selected: 0 });
    }
  }, [sessions, resumePickerGenRef, setResumePicker, setDispatchInput, setCursorOffset, mountedRef]);

  const resumePastAsBackground = useCallback(
    async (sessionId: string, title: string) => {
      const jobs = await listAllJobs();
      if (isSessionAlreadyInJobList(sessionId, jobs)) {
        setError(ALREADY_IN_LIST_MESSAGE);
        return;
      }
      resumePickerGenRef.current += 1;
      setResumePicker(null);
      dispatchingRef.current = true;
      try {
        await submitDispatch({
          intent: title || 'resume',
          name: title.slice(0, 40) || undefined,
          resumeSessionId: sessionId,
          forkSession: true,
          cwd: getCwd(),
          extraArgs: fleetSpawnExtraArgs,
          source: 'fleet-resume',
        });
        setError(null);
        await refresh();
      } catch (e) {
        setError((e as Error).message);
      } finally {
        dispatchingRef.current = false;
      }
    },
    [fleetSpawnExtraArgs, refresh, setError, resumePickerGenRef, setResumePicker, dispatchingRef],
  );

  const handleDispatch = useCallback(
    async (andOpen?: boolean) => {
      if (dispatchingRef.current) return;
      const rawForParse = dispatchMode === 'bash' ? `!${dispatchInput}` : dispatchInput;
      if (!rawForParse.trim()) return;

      // densable eSo: exit/quit/:q… from prompt composer exits FleetView (not bash).
      if (dispatchMode !== 'bash') {
        const quitToken = dispatchInput.trim().toLowerCase();
        if (FLEET_QUIT_TOKENS.has(quitToken)) {
          setDispatchInput('');
          setCursorOffset(0);
          setDispatchMode('prompt');
          forceExit();
          return;
        }
        // densable: bare /resume opens past-session picker → bg resume
        if (quitToken === '/resume' || quitToken.startsWith('/resume ')) {
          await openResumePicker();
          return;
        }
        if (quitToken === '/model' || quitToken.startsWith('/model ')) {
          const arg = dispatchInput.trim().slice(6).trim();
          if (arg.toLowerCase() === 'default') {
            setDispatchInput('');
            setCursorOffset(0);
            setSessionModel(undefined);
            setError(null);
            setInfo('Model for new sessions reset to default');
          } else if (arg) {
            setDispatchInput('');
            setCursorOffset(0);
            setSessionModel(arg);
            setError(null);
            setInfo(`Model set to ${arg} for new sessions from this window (not saved)`);
          } else {
            setDispatchInput('');
            setCursorOffset(0);
            setError(null);
            setInfo(null);
            const opts = [
              { value: 'sonnet', description: 'Balanced default model' },
              { value: 'opus', description: 'Most capable model' },
              { value: 'haiku', description: 'Fastest lightweight model' },
              { value: 'default', description: 'Reset to configured default' },
            ];
            const cur = sessionModel ?? 'default';
            setSettingPicker({
              setting: 'model',
              options: opts,
              selected: Math.max(
                0,
                opts.findIndex(o => o.value === cur),
              ),
            });
          }
          return;
        }
        if (quitToken === '/effort' || quitToken.startsWith('/effort ')) {
          const arg = dispatchInput.trim().slice(7).trim();
          const lower = arg.toLowerCase();
          if (/^(default|auto)$/.test(lower)) {
            setDispatchInput('');
            setCursorOffset(0);
            setSessionEffort(undefined);
            setError(null);
            setInfo('Effort for new sessions reset to the default');
          } else if (['low', 'medium', 'high', 'xhigh', 'max'].includes(lower)) {
            setDispatchInput('');
            setCursorOffset(0);
            setSessionEffort(lower);
            setError(null);
            setInfo(`Effort set to ${lower} for new sessions from this window (not saved)`);
          } else if (!arg) {
            setDispatchInput('');
            setCursorOffset(0);
            setError(null);
            setInfo(null);
            const opts = [
              ...['low', 'medium', 'high', 'xhigh', 'max'].map(v => ({
                value: v,
              })),
              { value: 'default', description: 'Reset to configured default' },
            ];
            const cur = sessionEffort ?? 'default';
            setSettingPicker({
              setting: 'effort',
              options: opts,
              selected: Math.max(
                0,
                opts.findIndex(o => o.value === cur),
              ),
            });
          } else {
            setError(null);
            setInfo(`Unknown effort '${arg}' — use low, medium, high, xhigh, max or default`);
          }
          return;
        }
        if (quitToken === '/fast' || quitToken.startsWith('/fast ')) {
          const arg = dispatchInput.trim().slice(5).trim();
          const lower = arg.toLowerCase();
          if (lower === 'default') {
            setDispatchInput('');
            setCursorOffset(0);
            setSessionFastMode(undefined);
            setError(null);
            setInfo('Fast mode for new sessions reset to default');
          } else if (lower === 'on' || lower === 'off') {
            setDispatchInput('');
            setCursorOffset(0);
            setSessionFastMode(lower === 'on');
            setError(null);
            setInfo(
              `Fast mode ${lower} for new sessions from this window (not saved)${lower === 'on' ? '. It draws from usage credits at a higher rate.' : ''}`,
            );
          } else if (!arg) {
            setDispatchInput('');
            setCursorOffset(0);
            setError(null);
            setInfo(null);
            const opts = [
              { value: 'on' },
              { value: 'off' },
              { value: 'default', description: 'Reset to configured default' },
            ];
            const cur = sessionFastMode === undefined ? 'off' : sessionFastMode ? 'on' : 'off';
            setSettingPicker({
              setting: 'fast',
              options: opts,
              selected: Math.max(
                0,
                opts.findIndex(o => o.value === cur),
              ),
            });
          } else {
            setError(null);
            setInfo(`Unknown /fast option '${arg}' — use on, off or default`);
          }
          return;
        }
        // densable Lc fleetHostCall — slash with host bag before free-form intent.
        if (quitToken.startsWith('/')) {
          const raw = dispatchInput.trim().slice(1);
          const [nameToken = '', argsRest = ''] = raw.split(/\s+(.*)/, 2);
          const cmd = commands.find(
            c => c.name === nameToken.toLowerCase() || c.aliases?.includes(nameToken.toLowerCase()),
          );
          if (cmd?.fleetHostCall && isCommandEnabled(cmd)) {
            setDispatchInput('');
            setCursorOffset(0);
            setDispatchMode('prompt');
            void Promise.resolve(
              cmd.fleetHostCall(
                {
                  exit: () => forceExit(),
                  // densable P("manual") → sf fleetview_update_manual with dispatchDefaults.
                  relaunch: async () => {
                    // Official 2.1.345 (#219): carry /model, /effort, and /fast
                    // new-session choices across an AgentView update relaunch.
                    const serializedChoices = serializeAgentViewRelaunchChoices({
                      model: sessionModel ?? effectiveDispatchDefaults?.model,
                      effort: sessionEffort ?? effectiveDispatchDefaults?.effort,
                      fastMode: sessionFastMode,
                    });
                    if (serializedChoices) {
                      process.env[CLAUDE_AGENTS_RELAUNCH_CHOICES_ENV] = serializedChoices;
                    } else {
                      delete process.env[CLAUDE_AGENTS_RELAUNCH_CHOICES_ENV];
                    }
                    await relaunchAgentsView({
                      mode: 'manual',
                      cwdFilter,
                      defaults: effectiveDispatchDefaults,
                      extraArgs: fleetRelaunchExtraArgs,
                      handOverDraft,
                      onError: msg => setError(msg),
                    });
                  },
                  login: () => onAction?.({ type: 'login' }),
                  setError: msg => {
                    setInfo(null);
                    setError(msg);
                  },
                  setInfo: msg => {
                    setError(null);
                    setInfo(msg);
                  },
                },
                argsRest,
              ),
            ).catch(err => {
              setError(err instanceof Error ? err.message : String(err));
            });
            return;
          }
          // Official 2.1.345 (#320): `/stop` has isEnabled() === false outside
          // a background session; intercept it explicitly so typing `/stop` in
          // `claude agents` does not fall through to parseDispatch and launch a
          // new session.
          if (nameToken.toLowerCase() === 'stop' || cmd?.name === 'stop') {
            setError(null);
            logEvent('tengu_slash_command_unavailable', {
              command_name: 'stop',
              surface: 'fleet-local',
              reason: 'unavailable_in_agent_view',
            });
            setInfo(getAgentViewStopSlashHint());
            return;
          }
          if (cmd && cmd.type !== 'prompt' && isCommandEnabled(cmd)) {
            setError(null);
            logEvent('tengu_slash_command_unavailable', {
              command_name: cmd.name,
              surface: 'fleet-local',
              reason: 'unavailable_in_agent_view',
            });
            setInfo(getAgentViewUnavailableSlashHint(cmd.name, getGlobalConfig().defaultToAgentsView));
            return;
          }
        }
      }

      const cwdMap = buildCwdBasenameMap(sessions);
      const templateTargets = fleetTemplates.map(t => ({ name: t.name }));
      const routineTargets = fleetRoutines.map(r => ({ name: r.name }));
      const parsed = parseDispatch(rawForParse, templateTargets, cwdMap, routineTargets);
      // Expand paste placeholders before submit (official jye).
      // Use !== undefined so empty bash (`!` / `!   `) is not collapsed to free-form.
      let expandedIntent = expandPastedTextRefs(parsed.intent, pastesRef.current);
      const expandedExec = parsed.exec !== undefined ? expandPastedTextRefs(parsed.exec, pastesRef.current) : undefined;

      // Bash path: empty / whitespace-only command
      if (expandedExec !== undefined && !expandedExec.trim()) {
        setError('Empty bash command');
        return;
      }
      // Official H5b short-prompt guard for free-form (not bash/matched/template/routine)
      if (
        expandedExec === undefined &&
        !parsed.matched &&
        !parsed.routine &&
        expandedIntent.trim().length < FLEET_MIN_INTENT_LEN
      ) {
        setError('Too short \u2014 describe the task');
        return;
      }

      dispatchingRef.current = true;
      try {
        // densable: n?.exec → launch.mode exec via $F_; template → agent;
        // routine is a separate dispatch field (not agent).
        const templateName = expandedExec ? undefined : parsed.templateName;
        // Official wbs: mint sessionId, write pasted-N.ext, replace [Image #N] with path.
        // Exec skips wbs. Do not put base64 on DispatchRequest.
        let dispatchSessionId: string | undefined;
        if (expandedExec === undefined) {
          const hasImages = parseFleetPasteRefs(expandedIntent).some(
            r => imagePastesRef.current[r.id]?.type === 'image',
          );
          if (hasImages) {
            dispatchSessionId = randomUUID();
            expandedIntent = await materializeFleetPastedImages(
              expandedIntent,
              imagePastesRef.current,
              getJobDirPath(dispatchSessionId.slice(0, 8)),
            );
          }
        }
        const dispatchCwd = parsed.cwd ?? getCwd();
        const pendingId = (dispatchSessionId ?? randomUUID()).slice(0, 8);
        const pending = mintFleetPending({
          id: pendingId,
          intent: expandedExec ? expandedExec : expandedIntent,
          cwd: dispatchCwd,
          template: templateName,
        });
        // Official updatePendings append before spawn @192163434
        setPendings(prev => appendFleetPending(prev, pending));
        let result: { short: string; sessionId: string };
        try {
          result = await submitDispatch({
            intent: expandedExec ? expandedExec : expandedIntent,
            name: expandedExec ? expandedExec.slice(0, 40) : (parsed.templateName ?? parsed.routine),
            agent: expandedExec ? undefined : parsed.templateName,
            routine: expandedExec ? undefined : parsed.routine,
            exec: expandedExec,
            cwd: dispatchCwd,
            extraArgs: fleetSpawnExtraArgs,
            source: 'fleet',
            sessionId: dispatchSessionId,
          });
        } catch (err) {
          setPendings(prev => removeFleetPending(prev, pendingId));
          throw err;
        }
        // Official patch pending sessionId after spawn @192164445
        setPendings(prev =>
          patchFleetPending(prev, pendingId, {
            ...pending,
            id: result.short,
            state: { ...pending.state, sessionId: result.sessionId },
          }),
        );
        if (templateName && templateName !== FLEET_DEFAULT_TEMPLATE_NAME) {
          const now = Date.now();
          saveGlobalConfig(c => ({
            ...c,
            agentLastUsed: { ...(c.agentLastUsed ?? {}), [templateName]: now },
          }));
          setAgentLastUsed(u => ({ ...u, [templateName]: now }));
        }
        setDispatchInput('');
        setCursorOffset(0);
        setDispatchMode('prompt');
        dispatchVimSetModeRef.current('INSERT');
        setVimMode('INSERT');
        pastesRef.current = {};
        imagePastesRef.current = {};
        pasteIdRef.current = 1;
        setError(null);
        await refresh();
        // Gold Lc: if(Ne) C.arm(Ut.id,null), F({type:"open",job:Ut,freshDispatch:!0})
        if (andOpen && onAction) {
          onAction({
            type: 'open',
            sessionId: result.sessionId,
            short: result.short,
          });
        }
      } finally {
        dispatchingRef.current = false;
      }
    },
    [
      dispatchInput,
      dispatchMode,
      refresh,
      fleetSpawnExtraArgs,
      sessions,
      fleetTemplates,
      fleetRoutines,
      forceExit,
      openResumePicker,
      onAction,
      commands,
      cwdFilter,
      effectiveDispatchDefaults,
      fleetRelaunchExtraArgs,
      handOverDraft,
      sessionModel,
      sessionEffort,
      sessionFastMode,
      dispatchingRef,
      setDispatchInput,
      setCursorOffset,
      setDispatchMode,
      setSessionModel,
      setSessionEffort,
      setSessionFastMode,
      setError,
      setInfo,
      setSettingPicker,
      pastesRef,
      imagePastesRef,
      pasteIdRef,
      setPendings,
      setAgentLastUsed,
      dispatchVimSetModeRef,
      setVimMode,
    ],
  );

  const applySelectedSuggestion = useCallback(() => {
    const selected = suggestions[selectedSuggestion];
    if (!selected) return;
    const at = dispatchInput.lastIndexOf('@');
    if (selected.displayText.startsWith('@') && at >= 0) {
      const next = dispatchInput.slice(0, at) + selected.displayText + ' ';
      setDispatchInput(next);
      setCursorOffset(next.length);
    } else {
      const text = selected.displayText + ' ';
      setDispatchInput(text);
      setCursorOffset(text.length);
    }
    setSuggestions([]);
    setShowAllAgents(false);
  }, [
    suggestions,
    selectedSuggestion,
    dispatchInput,
    setDispatchInput,
    setCursorOffset,
    setSuggestions,
    setShowAllAgents,
  ]);

  // -------------------------------------------------------------------------
  // Attach pre-check (verify PTY socket before exiting fleet view)
  // -------------------------------------------------------------------------

  const checkAndAttach = useCallback(
    async (
      short: string,
      session: SessionEntry,
      onActionCb: ((action: AgentViewAction) => void) | undefined,
      setErr: (msg: string | null) => void,
      trigger: 'enter' | 'esc' | 'click' = 'enter',
    ) => {
      const jobId = session.short ?? short;
      const isExec = isFleetExecJob({
        template: session.template,
        respawnFlags: session.respawnFlags,
      });
      const held =
        terminalHolderOf(
          {
            backend: session.backend,
            sessionId: session.sessionId,
            resumeSessionId: session.resumeSessionId,
          },
          terminalHolders,
        ) !== undefined;
      const viewState = getAgentViewSessionState();
      const gate = decideFleetOpenGate({
        heldInTerminal: held,
        deadEpochReapedAt: session.deadEpochReapedAt,
        settled: isFleetBhSettled({
          state: session.daemonState,
          tempo: session.tempo,
        }),
        isExec,
        jobId,
        forkRefusedJobId: viewState.forceFreshNextShort,
        deadEpochGoneJobId: viewState.deadEpochGoneJobId,
        deadEpochOfferedJobId: viewState.deadEpochOfferedJobId,
        deadEpochOfferAgeMs:
          viewState.deadEpochOfferedJobId === null
            ? Number.POSITIVE_INFINITY
            : Date.now() - viewState.deadEpochOfferedAt,
        offerArmed: isFleetDeadEpochOfferArmed({
          error,
          previewOpen,
          helpOpen,
          exitArmed,
          renaming: viewMode === 'rename',
          groupEdit: viewMode === 'group',
          deletePending: deleteConfirmSessionId !== null,
        }),
      });
      if (gate.action === 'refuse') {
        setErr(gate.error);
        return;
      }
      if (gate.action === 'offer') {
        viewState.forceFreshNextShort = null;
        viewState.restartOfferedJobId = null;
        viewState.deadEpochOfferedJobId = jobId;
        viewState.deadEpochOfferedAt = Date.now();
        setErr(gate.error);
        return;
      }
      if (gate.action === 'debounce') {
        viewState.deadEpochOfferedJobId = jobId;
        return;
      }
      if (gate.clearOffered) {
        viewState.deadEpochOfferedJobId = null;
      }
      // Official #49: only confirm unresponsive restart on non-Esc trigger when offer banner is active
      const forceUnresponsive =
        trigger !== 'esc' &&
        (error === FLEET_RESTART_OFFER_MSG || error === FLEET_RESTART_STOP_UNCONFIRMED_MSG) &&
        viewState.restartOfferedJobId === jobId &&
        !isExec;
      const afterNoResponse = viewState.restartOfferedJobId === jobId;
      if (afterNoResponse) {
        viewState.restartOfferedJobId = null;
      }
      // Official: Enter → respawnJob → onAction({type:'open'})
      // Attach goes through daemon control socket, no need to probe PTY socket directly
      if (onActionCb) {
        onActionCb({
          type: 'open',
          sessionId: session.sessionId ?? '',
          short: session.short ?? short,
          logPath: session.logPath,
          ...(forceUnresponsive ? { forceUnresponsive: true, replyOnResume: session.tempo === 'active' } : {}),
          ...(afterNoResponse ? { afterNoResponse: true } : {}),
        });
      }
    },
    [terminalHolders, error, previewOpen, helpOpen, exitArmed, viewMode, deleteConfirmSessionId],
  );

  /**
   * densable `up` @192190196 sha=c787d79639381466 — idle-shell spawn.
   * Gold aliases: `ye`/`lt`/`Du=(H)=>up(ra,H)` / `mf`. Callers pass origin
   * (`ye(X.origin)` @192261457, `lt(Ie.origin)`, `mf(Ke.origin)`).
   * `up` does not `setQuery("")` — typed-prompt drop is Lc dispatch-new
   * (`m.setQuery("")` after the prompt is the new session intent), not a
   * clear-on-new heuristic here. Do not attach an older job.
   */
  const openNewSessionRow = useCallback(
    async (origin?: string) => {
      if (isFleetNewSessionSpawnBusy(newSessionOpeningRef.current, attachingJobIdRef.current)) {
        return;
      }
      const attempt = ++newSessionAttemptRef.current;
      newSessionOpeningRef.current = true;
      setNewSessionOpening(true);
      dispatchingRef.current = true;
      setError(null);
      const isCurrent = () => attempt === newSessionAttemptRef.current;
      const cwd = origin || getCwd();
      const pendingId = randomUUID().slice(0, 8);
      const pending = mintFleetPending({ id: pendingId, intent: '', cwd });
      setPendings(prev => appendFleetPending(prev, pending));
      try {
        let result: { short: string; sessionId: string };
        try {
          result = await submitDispatch({
            intent: '',
            cwd,
            extraArgs: fleetSpawnExtraArgs,
            source: 'shell',
          });
        } catch (e) {
          setPendings(prev => removeFleetPending(prev, pendingId));
          if (!isCurrent()) return;
          setError(formatFleetNewSessionThrow(e));
          return;
        }
        setPendings(prev =>
          patchFleetPending(prev, pendingId, {
            ...pending,
            id: result.short,
            state: { ...pending.state, sessionId: result.sessionId },
          }),
        );
        if (!isCurrent()) return;
        await refresh();
        const job = await waitForFleetJobByShort(
          async () => {
            const jobs = await listAllJobs();
            return jobs.map(j => ({
              short: j.short,
              sessionId: j.state.sessionId,
            }));
          },
          result.short,
          { deadlineAt: Date.now() + FLEET_NEW_SESSION_WAIT_MS, isCurrent },
        );
        if (!isCurrent()) return;
        newSessionOpeningRef.current = false;
        setNewSessionOpening(false);
        if (!job) {
          setError(FLEET_NEW_SESSION_PENDING_MSG);
          return;
        }
        attachingJobIdRef.current = result.short;
        try {
          await checkAndAttach(
            result.short,
            {
              pid: 0,
              sessionId: result.sessionId,
              cwd,
              startedAt: Date.now(),
              kind: 'bg',
              short: result.short,
            },
            onAction,
            setError,
          );
        } finally {
          attachingJobIdRef.current = null;
        }
      } catch (e) {
        if (!isCurrent()) return;
        setError(formatFleetNewSessionThrow(e));
      } finally {
        if (isCurrent()) {
          dispatchingRef.current = false;
          newSessionOpeningRef.current = false;
          setNewSessionOpening(false);
        }
      }
    },
    [
      fleetSpawnExtraArgs,
      refresh,
      checkAndAttach,
      onAction,
      newSessionOpeningRef,
      attachingJobIdRef,
      newSessionAttemptRef,
      setNewSessionOpening,
      dispatchingRef,
      setError,
      setPendings,
    ],
  );

  const cancelNewSessionOpening = useCallback(() => {
    if (!newSessionOpeningRef.current) return false;
    newSessionAttemptRef.current += 1;
    newSessionOpeningRef.current = false;
    setNewSessionOpening(false);
    dispatchingRef.current = false;
    return true;
  }, [newSessionOpeningRef, newSessionAttemptRef, setNewSessionOpening, dispatchingRef]);

  /**
   * densable FleetView Esc terminal cascade after help/dispatch/bash/delete-arm:
   * densable JH = () => onAction({ type: "done" }) — one-shot exit, never open/attach.
   */
  const handleEscExit = useCallback(() => {
    if (cancelNewSessionOpening()) return;
    const decision = decideOriginEscAction({
      originJobId: enteredViaLeftArrow ? originSessionId : undefined,
      originRowPresent: originSessionPresent,
    });
    if (decision.kind === 'exit-with-hint' || decision.kind === 'attach-origin') {
      forceExit({ resumeHintRequested: true });
      return;
    }
    if (decision.kind === 'wait-starting') {
      setError(formatAttachError('ESTARTING'));
      return;
    }
    forceExit();
  }, [cancelNewSessionOpening, enteredViaLeftArrow, originSessionId, originSessionPresent, forceExit, setError]);

  const openJobBySlot = useCallback(
    (slot: number) => {
      // alt+1..9 — 1-based index into currently visible jobs
      const job = openableJobs[slot - 1];
      if (!job) return;
      const short = job.short ?? job.sessionId?.slice(0, 8) ?? '';
      void checkAndAttach(short, job, onAction, setError);
    },
    [openableJobs, onAction, checkAndAttach, setError],
  );

  return {
    openResumePicker,
    resumePastAsBackground,
    handleDispatch,
    applySelectedSuggestion,
    checkAndAttach,
    openNewSessionRow,
    cancelNewSessionOpening,
    handleEscExit,
    openJobBySlot,
  };
}

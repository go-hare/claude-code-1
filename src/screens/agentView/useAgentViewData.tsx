import { createConnection } from 'net';
import { useCallback, useEffect, useRef, useState } from 'react';
import { handleBgStart } from '../../cli/bg.js';
import type { SessionEntry } from '../../cli/bg/engine.js';
import { detectMacOsLogoutTokenLost, getControlSocketPath } from '../../daemon/bgWorker.js';
import { forceRespawnJob } from '../../daemon/forceRespawnJob.js';
import { listAllJobs, type BgJobState } from '../../daemon/jobState.js';
import { logEvent } from '../../services/analytics/index.js';
import { isEnvTruthy } from '../../utils/envUtils.js';
import { listAllLiveSessions } from '../../utils/udsClient.js';
import {
  buildAdoptedPeers,
  buildFleetStatuses,
  FLEET_REMOTE_POLL_MS,
  fleetRemotePoll,
  isFleetLogTailEligible,
  isFleetLoopKickState,
  isFleetPeersWanted,
  loadRemoteJobs,
  nextFleetStatuses,
  nextLogTails,
  pruneDeleteRefusals,
  readFleetLogTail,
  refreshLoopKicks,
  refreshRemoteJobsActivity,
  resetFhOverlay,
  archiveRemote as runArchiveRemote,
  stopRemote as runStopRemote,
  settleLandedPendings,
  shouldResetFhOverlay,
  type FleetAdoptedPeer,
  type FleetDeleteRefusals,
  type FleetLogTails,
  type FleetLoopKicks,
  type FleetPendingJob,
  type FleetRemoteJob,
  type FleetStatuses,
} from '../fleetView/fhFields.js';
import { buildTerminalHolders, deriveBand, sortSessions } from '../fleetView/helpers.js';
import { fleetJobChildren, fleetPrStatuses, prReviewStateFromEntry } from '../fleetView/prStatuses.js';
import {
  AUTO_RELAUNCH_MIN_INTERVAL_MS,
  computeJobLabel,
  findPinnedSessionToAutoRelaunch,
  pinnedSessionKey,
  REFRESH_INTERVAL_MS,
  worstPrReviewState,
} from './helpers.js';

export function useAgentViewData({
  cwdFilter,
  currentSessionId,
  simpleWantsRemote,
  fleetSpawnExtraArgs,
  setError,
}: {
  cwdFilter: string | undefined;
  currentSessionId: string | undefined;
  simpleWantsRemote: boolean;
  fleetSpawnExtraArgs: string[];
  setError: React.Dispatch<React.SetStateAction<string | null>>;
}) {
  const [sessions, setSessions] = useState<SessionEntry[]>([]);
  const [jobStatesBySessionId, setJobStatesBySessionId] = useState<ReadonlyMap<string, BgJobState>>(() => new Map());
  /** densable #t.terminalHolders — interactive peers holding a session. */
  const [terminalHolders, setTerminalHolders] = useState<ReadonlyMap<string, number>>(() => new Map());
  /** densable Fh leftover-missing fields — AgentView.refresh is gc.load / #O / #P. */
  const [logTails, setLogTails] = useState<FleetLogTails>(() => ({}));
  const [deleteRefusals, setDeleteRefusals] = useState<FleetDeleteRefusals>(() => new Map());
  const [loopKicks, setLoopKicks] = useState<FleetLoopKicks>(() => new Map());
  const loopKicksRef = useRef(loopKicks);
  loopKicksRef.current = loopKicks;
  const [overlaidLoadLanded, setOverlaidLoadLanded] = useState(false);
  const [adoptedPeers, setAdoptedPeers] = useState<FleetAdoptedPeer[]>([]);
  const [remoteJobs, setRemoteJobs] = useState<FleetRemoteJob[]>([]);
  const [remoteListLoaded, setRemoteListLoaded] = useState(false);
  const remoteJobsRef = useRef(remoteJobs);
  remoteJobsRef.current = remoteJobs;
  const remoteWantedRef = useRef(false);
  const remotePollStopRef = useRef<(() => void) | null>(null);
  const remoteGenRef = useRef(0);
  const remoteAttachedRef = useRef(true);
  const remoteStopUntilRef = useRef(new Map<string, number>());
  const remoteArchiveUntilRef = useRef(new Map<string, number>());
  const [pendings, setPendings] = useState<FleetPendingJob[]>([]);
  const [statuses, setStatuses] = useState<FleetStatuses>(() => new Map());
  /** Official rp `loopJobIds` — $ye shorts; not an Fh field. */
  const [loopJobIds, setLoopJobIds] = useState<ReadonlySet<string>>(() => new Set());

  /**
   * densable wL / yte — tombstone job shorts + full sessionIds while delete is
   * in flight so refresh cannot resurrect a row (zombie reappear when worker dead).
   */
  const deletedJobIdsRef = useRef(new Set<string>());
  const deletedSessionIdsRef = useRef(new Set<string>());
  const mountedRef = useRef(true);
  const probeSocketsRef = useRef<Set<import('net').Socket>>(new Set());
  const lastRelaunchRef = useRef(0);
  /** Monotonic refresh generation — stale async passes must not clobber newer results. */
  const refreshGenerationRef = useRef(0);
  /** When a refresh is in flight, a trailing refresh is scheduled after it settles. */
  const refreshInFlightRef = useRef(false);
  const refreshQueuedRef = useRef(false);

  /**
   * densable wL + yte + jF — mark job short / sessionIds as deleting so refresh
   * filters them out; returns release that removes the tombstone (on failure).
   */
  const tombstoneJob = useCallback((session: SessionEntry) => {
    const short = session.short ?? session.sessionId?.slice(0, 8) ?? '';
    if (!short) return () => {};
    deletedJobIdsRef.current.add(short);
    const sids = [session.sessionId].filter((id): id is string => typeof id === 'string' && id.length > 0);
    for (const id of sids) deletedSessionIdsRef.current.add(id);
    // Bump generation so any in-flight refresh cannot clobber after optimistic remove.
    refreshGenerationRef.current += 1;
    return () => {
      deletedJobIdsRef.current.delete(short);
      for (const id of sids) deletedSessionIdsRef.current.delete(id);
      refreshGenerationRef.current += 1;
    };
  }, []);

  // -------------------------------------------------------------------------
  // Data fetching
  // -------------------------------------------------------------------------

  const refresh = useCallback(async () => {
    // Coalesce overlapping 3s ticks + manual refreshes: only one pass at a time,
    // and a single trailing pass if another was requested while in flight.
    if (refreshInFlightRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    refreshInFlightRef.current = true;
    const generation = ++refreshGenerationRef.current;
    try {
      // Official W1H + 2.1.293 (#312): read job state files from ~/.claude/jobs/<short>/state.json.
      // Preserve existing session list on transient fs errors (e.g. EMFILE/ENFILE) instead of
      // replacing it with empty/placeholder rows.
      let transientReadError = false;
      const jobs = await listAllJobs({
        onTransientReadError: () => {
          transientReadError = true;
        },
      });
      if (generation !== refreshGenerationRef.current) return;
      if (transientReadError) return;

      // Convert to SessionEntry (no stale detection on load — matches official)
      let entries: SessionEntry[] = jobs.map(({ short, state: job }) => {
        const createdMs = Date.parse(job.createdAt);
        const updatedMs = Date.parse(job.updatedAt);
        return {
          pid: job.pid ?? 0,
          sessionId: job.sessionId,
          short,
          cwd: job.cwd,
          // Guard NaN — invalid createdAt would render as "NaNd" / overflow age col.
          startedAt: Number.isFinite(createdMs) ? createdMs : Date.now(),
          kind: 'bg' as const,
          name: computeJobLabel(job, currentSessionId),
          status:
            job.state === 'working'
              ? job.tempo === 'active'
                ? 'busy'
                : job.tempo === 'blocked'
                  ? 'waiting'
                  : 'busy'
              : job.state === 'blocked'
                ? 'waiting'
                : job.state,
          updatedAt: Number.isFinite(updatedMs) ? updatedMs : Date.now(),
          engine: 'detached' as const,
          lastMessage: job.detail || undefined,
          waitingFor: job.needs || job.block?.questions?.[0]?.question || undefined,
          pinned: job.pinned,
          gitBranch: job.worktreeBranch,
          prReviewState: undefined, // filled below from children PR status
          prUrl: undefined,
          prCount: undefined,
          group: job.group,
          archived: job.archived,
          sortOrder: job.sortOrder,
          stateSortOrder: job.stateSortOrder,
          firstTerminalAt: (() => {
            if (!job.firstTerminalAt) return undefined;
            const ms = Date.parse(job.firstTerminalAt);
            return Number.isFinite(ms) ? ms : undefined;
          })(),
          backend: job.backend,
          resumeSessionId: job.resumeSessionId,
          deadEpochReapedAt: job.deadEpochReapedAt,
          template: job.template,
          respawnFlags: job.respawnFlags,
          tempo: job.tempo,
          daemonState: job.state,
          children: job.children ?? null,
        };
      });

      let live: Awaited<ReturnType<typeof listAllLiveSessions>> = [];
      try {
        live = await listAllLiveSessions();
        if (generation !== refreshGenerationRef.current) return;
        setTerminalHolders(buildTerminalHolders(live, process.pid));
      } catch {
        if (generation !== refreshGenerationRef.current) return;
        setTerminalHolders(new Map());
      }

      // Official gc #x + load() PR slice (leftover host = this refresh).
      try {
        await fleetPrStatuses.loadOnAttach();
        if (generation !== refreshGenerationRef.current) return;
        await fleetPrStatuses.refreshFromJobs(jobs.map(j => j.state));
        if (generation !== refreshGenerationRef.current) return;
        for (const entry of entries) {
          const job = jobs.find(j => j.state.sessionId === entry.sessionId);
          const children = fleetJobChildren(job?.state.children).filter(
            c => c.kind !== 'frame' && c.href.includes('/pull/'),
          );
          if (!children.length) continue;
          entry.prCount = children.length;
          const first = children[0]!;
          entry.prUrl = first.href;
          const firstMatch = /\/pull\/(\d+)/.exec(first.href);
          if (firstMatch) entry.prNumber = Number(firstMatch[1]);
          const worst = worstPrReviewState(
            children.map(c => prReviewStateFromEntry(fleetPrStatuses.prStatuses.get(c.href))),
          );
          if (worst !== undefined) entry.prReviewState = worst;
        }
      } catch {
        // best-effort
      }

      // Official W1H: only uses job state files. No listLiveSessions merge.

      // Get live detail from daemon subscribe (official: streamTail → last line)
      try {
        const { getControlSocketPath } = await import('../../daemon/controlSocket.js');
        const { jsonParse } = await import('../../utils/slowOperations.js');
        if (!mountedRef.current || generation !== refreshGenerationRef.current) return;
        const net = require('net') as typeof import('net');
        const socketPath = getControlSocketPath();

        await Promise.all(
          entries.map(async entry => {
            if (entry.lastMessage) return; // Already has detail
            if (!mountedRef.current || generation !== refreshGenerationRef.current) return;
            // Prefer daemon short (attach correctness) over sessionId slice.
            const short = entry.short ?? entry.sessionId?.slice(0, 8);
            if (!short) return;
            try {
              const detail = await new Promise<string | undefined>(resolve => {
                if (!mountedRef.current || generation !== refreshGenerationRef.current) {
                  resolve(undefined);
                  return;
                }
                let settled = false;
                const sock = new net.Socket();
                probeSocketsRef.current.add(sock);
                const finish = (value: string | undefined) => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  probeSocketsRef.current.delete(sock);
                  sock.destroy();
                  resolve(value);
                };
                const timer = setTimeout(() => {
                  finish(undefined);
                }, 500);
                sock.on('error', () => {
                  finish(undefined);
                });
                sock.on('close', () => {
                  finish(undefined);
                });
                sock.on('connect', () => {
                  sock.write(
                    JSON.stringify({
                      proto: 1,
                      op: 'subscribe',
                      short,
                      tail: 200,
                    }) + '\n',
                  );
                });
                let buf = '';
                sock.on('data', (chunk: Buffer) => {
                  buf += chunk.toString();
                  const nl = buf.indexOf('\n');
                  if (nl < 0) return;
                  try {
                    const msg = jsonParse(buf.slice(0, nl)) as Record<string, unknown>;
                    if (msg.type === 'snapshot' && Array.isArray(msg.streamTail)) {
                      const allText = (msg.streamTail as string[]).join('');
                      // Strip ANSI escapes to get readable text
                      const stripped = allText.replace(
                        // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal escapes
                        /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[()].|\r/g,
                        '',
                      );
                      const lines = stripped
                        .split('\n')
                        .map(l => l.trim())
                        .filter(l => l.length > 3);
                      for (let i = lines.length - 1; i >= 0; i--) {
                        const l = lines[i]!;
                        if (!l.startsWith('─') && !l.startsWith('❯') && !l.startsWith('←') && !l.startsWith('↑')) {
                          finish(l.slice(0, 120));
                          return;
                        }
                      }
                    }
                    finish(undefined);
                  } catch {
                    finish(undefined);
                  }
                });
                sock.connect(socketPath);
              });
              if (detail) entry.lastMessage = detail;
            } catch {}
          }),
        );
      } catch {}

      if (cwdFilter) {
        const normalized = cwdFilter.replace(/\\/g, '/').toLowerCase();
        entries = entries.filter(s => s.cwd?.replace(/\\/g, '/').toLowerCase().startsWith(normalized));
      }

      // densable wL / yte: hide jobs mid-delete so dead-worker refresh cannot resurrect them.
      if (deletedJobIdsRef.current.size > 0 || deletedSessionIdsRef.current.size > 0) {
        entries = entries.filter(s => {
          const short = s.short ?? s.sessionId?.slice(0, 8) ?? '';
          if (short && deletedJobIdsRef.current.has(short)) return false;
          if (s.sessionId && deletedSessionIdsRef.current.has(s.sessionId)) return false;
          return true;
        });
      }

      // Drop stale results if a newer generation was started (or we were
      // superseded while awaiting listAllJobs / gh probes).
      if (generation !== refreshGenerationRef.current) return;

      // Official gc.load / #O / #P leftover-missing Fh writes (not a second store).
      const nextStatuses = buildFleetStatuses(live);
      setStatuses(prev => nextFleetStatuses(prev, nextStatuses));
      const landedIds = new Set(entries.map(s => s.short ?? s.sessionId?.slice(0, 8) ?? '').filter(Boolean));
      setPendings(prev => settleLandedPendings(prev, landedIds));
      setLoopJobIds(new Set(jobs.filter(j => isFleetLoopKickState(j.state)).map(j => j.short)));
      if (isFleetPeersWanted()) {
        const jobSessionIds = new Set(jobs.map(j => j.state.sessionId).filter((id): id is string => !!id));
        setAdoptedPeers(buildAdoptedPeers(live, jobSessionIds, process.pid));
      } else {
        setAdoptedPeers([]);
      }
      const liveRefusalIds = new Set([...jobs.map(j => j.short), ...deletedJobIdsRef.current]);
      setDeleteRefusals(prev => pruneDeleteRefusals(prev, liveRefusalIds));

      const tailPairs = await Promise.all(
        jobs
          .filter(j => isFleetLogTailEligible(j.state))
          .map(async j => [j.short, await readFleetLogTail({ state: j.state })] as const),
      );
      if (generation !== refreshGenerationRef.current) return;
      setLogTails(prev => nextLogTails(prev, tailPairs));

      const nextKicks = await refreshLoopKicks(
        jobs.map(j => ({ state: j.state })),
        loopKicksRef.current,
      );
      if (generation !== refreshGenerationRef.current) return;
      loopKicksRef.current = nextKicks;
      setLoopKicks(nextKicks);

      // Official load `#r>0` → overlaidLoadLanded true. Leftover view is attached.
      setJobStatesBySessionId(new Map(jobs.map(j => [j.state.sessionId, j.state])));
      setOverlaidLoadLanded(true);
      setSessions(sortSessions(entries));
    } catch (e) {
      if (generation === refreshGenerationRef.current) {
        setError((e as Error).message);
      }
    } finally {
      refreshInFlightRef.current = false;
      if (refreshQueuedRef.current && mountedRef.current) {
        refreshQueuedRef.current = false;
        // Trailing refresh after coalesced requests.
        void refresh();
      }
    }
  }, [cwdFilter, currentSessionId, setError]);

  useEffect(() => {
    void refresh();
    const interval = setInterval(() => void refresh(), REFRESH_INTERVAL_MS);
    return () => {
      clearInterval(interval);
      // Invalidate any in-flight refresh so it cannot setState after unmount /
      // after deps change that recreated `refresh`.
      refreshGenerationRef.current += 1;
      refreshQueuedRef.current = false;
      // Official #P only on last view detach (empty-deps effect below),
      // not when `refresh` identity changes.
    };
  }, [refresh]);

  const fhOverlayRef = useRef({
    pendings,
    remoteJobs,
    remoteListLoaded,
    overlaidLoadLanded,
  });
  fhOverlayRef.current = {
    pendings,
    remoteJobs,
    remoteListLoaded,
    overlaidLoadLanded,
  };
  useEffect(() => {
    return () => {
      const cur = fhOverlayRef.current;
      if (!shouldResetFhOverlay(cur)) return;
      const next = resetFhOverlay(cur);
      setPendings(next.pendings);
      setRemoteJobs(next.remoteJobs);
      setRemoteListLoaded(next.remoteListLoaded);
      setOverlaidLoadLanded(next.overlaidLoadLanded);
    };
  }, []);

  const loadRemote = useCallback(() => {
    const generation = ++remoteGenRef.current;
    void loadRemoteJobs({
      generation,
      currentGeneration: () => remoteGenRef.current,
      prev: remoteJobsRef.current,
      attached: remoteAttachedRef.current,
      stopUntil: remoteStopUntilRef.current,
      archiveUntil: remoteArchiveUntilRef.current,
      onError: err => {
        void import('../../utils/debug.js').then(({ logForDebugging }) => {
          logForDebugging(`[fleet:remote] poll mapper threw: ${err instanceof Error ? err.message : String(err)}`);
        });
      },
    }).then(result => {
      if (!result) return;
      if (result.jobs) setRemoteJobs(result.jobs);
      if (result.loaded) setRemoteListLoaded(true);
    });
  }, []);

  const startRemoteI = useCallback(() => {
    setRemoteJobs(jobs => refreshRemoteJobsActivity(jobs));
    loadRemote();
    remotePollStopRef.current?.();
    remotePollStopRef.current = fleetRemotePoll(
      {
        setTimeout: (fn, ms) => {
          const id = setTimeout(fn, ms);
          return () => clearTimeout(id);
        },
      },
      loadRemote,
      FLEET_REMOTE_POLL_MS,
    );
  }, [loadRemote]);

  const remoteJobOf = useCallback((session: SessionEntry) => {
    return remoteJobsRef.current.find(job => job.id === session.short || job.state?.sessionId === session.sessionId);
  }, []);

  // Official gc `stopRemote` @192140769. Leftover host is AgentView X-stop.
  const stopRemote = useCallback(
    async (job: FleetRemoteJob) => {
      await runStopRemote({
        job,
        stopUntil: remoteStopUntilRef.current,
        updateRemoteJobs: fn => setRemoteJobs(fn),
        loadRemote,
        onError: err => {
          void import('../../utils/debug.js').then(({ logForDebugging }) => {
            logForDebugging(
              `[fleet:remote] interrupt ${job.state?.sessionId ?? ''} failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        },
      });
    },
    [loadRemote],
  );

  // Official gc `archiveRemote` @192141350. Leftover host is AgentView `a`.
  const archiveRemote = useCallback(
    async (job: FleetRemoteJob) => {
      await runArchiveRemote({
        job,
        archiveUntil: remoteArchiveUntilRef.current,
        updateRemoteJobs: fn => setRemoteJobs(fn),
        loadRemote,
        onError: err => {
          void import('../../utils/debug.js').then(({ logForDebugging }) => {
            logForDebugging(
              `[fleet:remote] archive ${job.state?.sessionId ?? ''} failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        },
      });
    },
    [loadRemote],
  );

  const setRemoteWanted = useCallback(
    (wanted: boolean) => {
      if (wanted === remoteWantedRef.current) return;
      remoteWantedRef.current = wanted;
      if (!remoteAttachedRef.current) return;
      if (wanted) startRemoteI();
      else {
        remotePollStopRef.current?.();
        remotePollStopRef.current = null;
      }
    },
    [startRemoteI],
  );

  useEffect(() => {
    mountedRef.current = true;
    remoteAttachedRef.current = true;
    return () => {
      mountedRef.current = false;
      remoteAttachedRef.current = false;
      remotePollStopRef.current?.();
      remotePollStopRef.current = null;
      for (const sock of probeSocketsRef.current) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      probeSocketsRef.current.clear();
    };
  }, []);

  // Official `k(()=>{Q.setRemoteWanted(Z)},[Q,Z])`.
  useEffect(() => {
    setRemoteWanted(simpleWantsRemote);
  }, [setRemoteWanted, simpleWantsRemote]);

  // Tab title: show awaiting-input count
  // Official 2.1.336 (#175): honor CLAUDE_CODE_DISABLE_TERMINAL_TITLE when
  // opening/viewing sessions from the Agents view.
  useEffect(() => {
    if (isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE)) {
      return;
    }
    const awaitingCount = sessions.filter(s => deriveBand(s) === 'blocked').length;
    const title = awaitingCount > 0 ? `Claude agents (${awaitingCount} awaiting)` : 'Claude agents';
    process.stdout.write(`\x1b]0;${title}\x07`);
    return () => {
      if (!isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE)) {
        process.stdout.write('\x1b]0;\x07');
      }
    };
  }, [sessions]);

  // Auto-relaunch: if a previously-pinned live session disappears unexpectedly, respawn it.
  // Explicitly deleted/archived/unpinned sessions and pid === 0 startup placeholders are excluded.
  const pinnedSessionsRef = useRef<Map<string, SessionEntry>>(new Map());
  const userRemovedPinnedRef = useRef<Set<string>>(new Set());
  const markUserRemovedPinned = useCallback((session: SessionEntry) => {
    const key = pinnedSessionKey(session);
    if (key) {
      userRemovedPinnedRef.current.add(key);
      pinnedSessionsRef.current.delete(key);
    }
    if (session.sessionId) {
      userRemovedPinnedRef.current.add(session.sessionId);
      userRemovedPinnedRef.current.add(session.sessionId.slice(0, 8));
      pinnedSessionsRef.current.delete(session.sessionId);
    }
  }, []);
  useEffect(() => {
    const nextPinned = new Map<string, SessionEntry>();
    for (const s of sessions) {
      const key = pinnedSessionKey(s);
      if (s.pinned && !s.archived && s.pid > 0 && key) {
        nextPinned.set(key, s);
      }
    }
    if (!sessions.length) {
      for (const key of [...pinnedSessionsRef.current.keys()]) {
        if (userRemovedPinnedRef.current.has(key)) {
          pinnedSessionsRef.current.delete(key);
        }
      }
      return;
    }

    const now = Date.now();
    const canRelaunch = now - lastRelaunchRef.current >= AUTO_RELAUNCH_MIN_INTERVAL_MS;
    if (canRelaunch) {
      const missing = findPinnedSessionToAutoRelaunch({
        previousPinned: pinnedSessionsRef.current,
        currentSessions: sessions,
        userRemovedIds: userRemovedPinnedRef.current,
        deletedJobIds: deletedJobIdsRef.current,
        deletedSessionIds: deletedSessionIdsRef.current,
      });
      if (missing) {
        lastRelaunchRef.current = now;
        const name = missing.name ?? `respawn-${missing.pid}`;
        void handleBgStart([
          '-p',
          `Continue the previous task (session "${name}" was restarted)`,
          '--name',
          name,
          ...fleetSpawnExtraArgs,
        ]).then(refresh);
      }
    }

    pinnedSessionsRef.current = nextPinned;
  }, [sessions, refresh, fleetSpawnExtraArgs]);

  // Official 2.1.345 (#241): hold a lightweight daemon presence lease while
  // AgentView is open so finished agents stay warm for 4h instead of 1h.
  useEffect(() => {
    let closed = false;
    let leaseSocket: ReturnType<typeof createConnection> | null = null;
    try {
      const sock = createConnection(getControlSocketPath());
      leaseSocket = sock;
      sock.unref?.();
      sock.on('connect', () => {
        if (closed) {
          sock.destroy();
          return;
        }
        try {
          sock.write(`${JSON.stringify({ op: 'lease', client: 'agents-view', proto: 1 })}\n`);
        } catch {
          // best-effort lease
        }
      });
      sock.on('error', () => {
        // daemon may not be running yet; ignore
      });
    } catch {
      // best-effort lease
    }
    return () => {
      closed = true;
      try {
        leaseSocket?.destroy();
      } catch {
        // ignore
      }
    };
  }, []);

  // Official 2.1.345 (#207): on macOS, detect background sessions that lost
  // Keychain / login-session sign-in or network access after macOS logout and
  // respawn them cleanly once when `claude agents` opens.
  const tokenLostRespawnedRef = useRef(new Set<string>());
  useEffect(() => {
    if (process.platform !== 'darwin' || jobStatesBySessionId.size === 0) return;
    const toRespawn: string[] = [];
    for (const job of jobStatesBySessionId.values()) {
      const short = job.sessionId.slice(0, 8);
      if (!short || tokenLostRespawnedRef.current.has(short)) continue;
      if (detectMacOsLogoutTokenLost({ platform: 'darwin', jobState: job })) {
        tokenLostRespawnedRef.current.add(short);
        toRespawn.push(short);
      }
    }
    if (toRespawn.length === 0) return;
    void (async () => {
      for (const short of toRespawn) {
        logEvent('tengu_bg_adopt_token_lost_respawn', {});
        await forceRespawnJob(short).catch(() => {});
      }
      void refresh();
    })();
  }, [jobStatesBySessionId, refresh]);

  return {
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
  };
}

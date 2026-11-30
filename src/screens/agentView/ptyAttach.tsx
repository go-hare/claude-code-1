import { enterAltScreenSequence, supportsExtendedKeys } from '@anthropic/ink';
import {
  evaluateRespawnTranscriptGate,
  FLEET_FORCE_RESTART_MSG,
  FORK_TRANSCRIPT_NEVER_MATERIALIZED,
} from '../../daemon/transcriptProbe.js';
import {
  ATTACH_SOCKET_UNREACHABLE_RE,
  ATTACH_STILL_STARTING_RE,
  DEAD_EPOCH_TRANSCRIPT_GONE,
  FLEET_DEAD_EPOCH_GONE,
  formatAttachError,
} from '../fleetView/helpers.js';
import { FLEET_RESTART_OFFER_MSG, FLEET_RESTART_STOP_UNCONFIRMED_MSG, getAgentViewSessionState } from './helpers.js';

/**
 * Ensure daemon is running (official: KF / ensureDaemonRunning).
 * Delegates to daemon/installPrompt denser: GPo plan, install Dialog/readline,
 * or in-process bgManager transient spawn.
 */
export async function ensureDaemonRunning(opts?: { forceTransient?: boolean }): Promise<{
  ok: boolean;
  reason?: string;
  askInstall?: boolean;
  manager: { close(): Promise<void> } | null;
}> {
  const { ensureDaemonRunning: ensure } = await import('../../daemon/installPrompt.js');
  return ensure(opts);
}

export async function attachToPtySession(
  short: string,
  opts?: {
    forceUnresponsive?: boolean;
    replyOnResume?: boolean;
    afterNoResponse?: boolean;
  },
): Promise<{ error?: string }> {
  const { attachToSession } = await import('../../daemon/clientAttach.js');
  const { sendControlRequest } = await import('../../daemon/controlSocket.js');
  const { listAllJobs } = await import('../../daemon/jobState.js');

  const viewState = getAgentViewSessionState();
  // densable tYo: second enter while force-armed → force fresh prompt
  const forceFresh = viewState.forceFreshNextShort === short;
  if (forceFresh) viewState.forceFreshNextShort = null;

  const forceUnresponsive = Boolean(opts?.forceUnresponsive);
  const replyOnResume = Boolean(opts?.replyOnResume);
  const afterNoResponse = Boolean(opts?.afterNoResponse);

  // Official flow: try attach → if ENOJOB → respawn → retry attach.
  // When forceUnresponsive is confirmed, skip re-attaching to the stuck worker and respawn directly.
  let result: Awaited<ReturnType<typeof attachToSession>> = forceUnresponsive
    ? { outcome: 'error', msg: 'ENOJOB' }
    : await attachToSession(short, {
        alreadyInAlt: true,
        gateStdinUntilFirstFrame: true,
      });
  // densable vZn @188812447: zot (ENOENT/ECONNREFUSED/ECONNRESET/control socket
  // closed) → F2({forceTransient:true}) then re-attach. Do not invent a new
  // compositor — reuse ensureDaemonRunning next to this attach host.
  if (!forceUnresponsive && result.outcome === 'error' && result.msg && ATTACH_SOCKET_UNREACHABLE_RE.test(result.msg)) {
    const started = await ensureDaemonRunning({ forceTransient: true });
    if (started.ok) {
      result = await attachToSession(short, {
        alreadyInAlt: true,
        gateStdinUntilFirstFrame: true,
      });
    }
  }
  // gold vZn: after zot retry, wait while Got (ERESPAWNING|ESTARTING), 20 * 500ms
  if (!forceUnresponsive) {
    for (let w = 0; result.msg && ATTACH_STILL_STARTING_RE.test(result.msg) && w < 20; w++) {
      await new Promise(r => setTimeout(r, 500));
      result = await attachToSession(short, {
        alreadyInAlt: true,
        gateStdinUntilFirstFrame: true,
      });
    }
  }
  let respawned = false;
  let waitedForBoot = false;

  if (forceUnresponsive || (result.outcome === 'error' && result.msg?.includes('ENOJOB'))) {
    // Session not in daemon (or confirmed unresponsive restart) — respawn it (official: S8_ / densable Xyr)
    const jobs = await listAllJobs();
    const job = jobs.find(j => j.short === short || j.state.sessionId === short || j.state.sessionId.startsWith(short));
    if (job) {
      const resumeId = job.state.resumeSessionId ?? job.state.sessionId;
      const attachShort = job.short || short;
      const { probeJobAlive, xyrPreflightBeforeRespawn } = await import('../../daemon/xyrRespawn.js');
      // densable 2.1.246 Kn/Ti: worker still booting (present, not alive).
      // Opening it must retry attach — not kill+respawn (Windows race).
      if (!forceFresh && !forceUnresponsive) {
        const bootProbe = await probeJobAlive(attachShort);
        if (bootProbe.present && !bootProbe.alive) {
          waitedForBoot = true;
          for (let i = 0; i < 20; i++) {
            await new Promise(r => setTimeout(r, 500));
            result = await attachToSession(attachShort, {
              alreadyInAlt: true,
              gateStdinUntilFirstFrame: true,
            });
            if (result.outcome !== 'error' || !result.msg?.includes('ENOJOB')) {
              break;
            }
          }
        }
      }
      if (!waitedForBoot && (forceUnresponsive || (result.outcome === 'error' && result.msg?.includes('ENOJOB')))) {
        // densable Xyr: hLp / D9e / gLp before IAe (Zxe after hasMessages)
        const preflight = await xyrPreflightBeforeRespawn({
          short: attachShort,
          resumeSessionId: resumeId,
          hasMessages: false,
          force: forceFresh || forceUnresponsive,
          forceRefusalRetry: forceFresh,
        });
        if (preflight.error) {
          // densable remount restore: BwH (enterAlt + 2J + H [+ extended keys])
          process.stdout.write(enterAltScreenSequence(supportsExtendedKeys()));
          if (forceUnresponsive && /couldn't stop/i.test(preflight.error)) {
            viewState.restartOfferedJobId = attachShort;
            return { error: FLEET_RESTART_STOP_UNCONFIRMED_MSG };
          }
          return { error: preflight.error };
        }
        const effectiveResumeId = preflight.resumeSessionId;
        const effectiveSessionId = preflight.rotated ? effectiveResumeId : job.state.sessionId;
        // densable IAe/NPn/Xyr gate (client-side preflight + daemon re-check)
        const gate = await evaluateRespawnTranscriptGate({
          short: attachShort,
          sessionId: effectiveSessionId,
          resumeSessionId: effectiveResumeId,
          cwd: job.state.cwd,
          bgIsolation: job.state.bgIsolation ?? 'none',
          linkScanPath: job.state.linkScanPath,
          forceRefusalRetry: forceFresh,
          forceFreshPrompt: forceFresh,
          deadEpochReapedAt: job.state.deadEpochReapedAt,
        });
        const hasMessages = gate.allow && gate.probe.hasMessages;

        // densable tYo: refuse + arm when fork handoff never materialized
        if (!gate.allow) {
          process.stdout.write(enterAltScreenSequence(supportsExtendedKeys()));
          if (gate.errorCode === DEAD_EPOCH_TRANSCRIPT_GONE) {
            viewState.deadEpochGoneJobId = job.short || short;
            return { error: FLEET_DEAD_EPOCH_GONE };
          }
          viewState.forceFreshNextShort = short;
          return { error: FLEET_FORCE_RESTART_MSG };
        }

        // densable R = hasMessages && !exec → Zxe resume_session_live_elsewhere
        if (hasMessages && !preflight.rotated) {
          const { findResumeSessionConflict: findConflict, formatResumeSessionLiveElsewhereError } = await import(
            '../../daemon/xyrRespawn.js'
          );
          const conflict = await findConflict(effectiveResumeId, {
            excludeJobIds: [short, attachShort],
          });
          if (conflict) {
            process.stdout.write(enterAltScreenSequence(supportsExtendedKeys()));
            return {
              error: formatResumeSessionLiveElsewhereError(conflict.kind),
            };
          }
        }

        // densable Xyr `$`: initialPrompt ?? queuedPrompt ?? (w||N ? void : intent)
        // w = hasMessages; N = resumeSessionId points at a different session.
        // Daemon re-resolves and strips client args when $ is void 0.
        const { resolveRespawnLaunchPrompt } = await import('../../daemon/transcriptProbe.js');
        const resumePointsElsewhere =
          !preflight.rotated &&
          job.state.resumeSessionId !== undefined &&
          job.state.resumeSessionId !== job.state.sessionId;
        const skipIntentReplay = hasMessages || resumePointsElsewhere || forceFresh;
        const resolvedPrompt = resolveRespawnLaunchPrompt({
          queuedPrompt: job.state.queuedPrompt,
          intent: job.state.intent,
          skipIntentReplay,
        });
        const launch =
          hasMessages && !forceFresh
            ? {
                mode: 'resume' as const,
                sessionId: effectiveResumeId,
                fork: false,
                flagArgs: job.state.respawnFlags ?? [],
                // densable: only attach `-- $` when $ is defined
                args: resolvedPrompt ? ['--', resolvedPrompt] : [],
              }
            : {
                mode: 'prompt' as const,
                args: resolvedPrompt ? ['--', resolvedPrompt] : [],
              };

        const resp = await sendControlRequest(
          {
            proto: 1,
            op: 'dispatch',
            d: {
              short: attachShort,
              sessionId: effectiveSessionId,
              intent: job.state.intent,
              source: 'respawn',
              cwd: job.state.cwd,
              launch,
              env: {},
              isolation: job.state.bgIsolation === 'worktree' ? 'worktree' : 'none',
              respawnFlags: job.state.respawnFlags ?? [],
              cols: process.stdout.columns || 120,
              rows: process.stdout.rows || 30,
              // densable Xyr forceRefusalRetry on second enter
              ...(forceFresh ? { forceRefusalRetry: true, force: true } : {}),
              // Official #49: confirmed restart of unresponsive worker (+ reply-on-resume when active)
              ...(forceUnresponsive ? { forceUnresponsive: true } : {}),
              ...(replyOnResume ? { replyOnResume: true } : {}),
            },
            timeoutMs: 10000,
          },
          { timeoutMs: 12000 },
        );

        if (resp.ok) {
          respawned = true;
          for (let i = 0; i < 20; i++) {
            await new Promise(r => setTimeout(r, 500));
            result = await attachToSession(attachShort, {
              alreadyInAlt: true,
              gateStdinUntilFirstFrame: true,
            });
            if (result.outcome !== 'error' || !result.msg?.includes('ENOJOB')) break;
          }
        } else {
          process.stdout.write(enterAltScreenSequence(supportsExtendedKeys()));
          const errMsg = (resp as { error?: string; errorCode?: string; code?: string }).error ?? 'respawn failed';
          const code = (resp as { errorCode?: string; code?: string }).errorCode ?? (resp as { code?: string }).code;
          if (code === 'kill_unconfirmed') {
            viewState.restartOfferedJobId = job.short || short;
            return { error: FLEET_RESTART_STOP_UNCONFIRMED_MSG };
          }
          if (code === DEAD_EPOCH_TRANSCRIPT_GONE || code === 'dead_epoch_transcript_gone') {
            viewState.deadEpochGoneJobId = job.short || short;
            return { error: FLEET_DEAD_EPOCH_GONE };
          }
          if (
            code === FORK_TRANSCRIPT_NEVER_MATERIALIZED ||
            code === 'fork_transcript_never_materialized' ||
            errMsg.includes('no saved transcript')
          ) {
            viewState.forceFreshNextShort = short;
            return { error: FLEET_FORCE_RESTART_MSG };
          }
          return { error: formatAttachError(errMsg) };
        }
      }
    }
  }

  // densable after detach: if(X) process.stdout.write(BwH()) then createRoot.
  // Local always remounts FleetView in alt — restore via densable BwH (not 1049h+r).
  process.stdout.write(enterAltScreenSequence(supportsExtendedKeys()));

  // Clean detach / disconnect after successful attach — no remount error.
  if (result.outcome === 'detached' || result.outcome === 'disconnected') {
    return {};
  }
  if (result.outcome === 'error') {
    if (
      !afterNoResponse &&
      !forceUnresponsive &&
      result.msg &&
      /did not respond|not responding|unresponsive/i.test(result.msg)
    ) {
      viewState.restartOfferedJobId = short;
      return { error: FLEET_RESTART_OFFER_MSG };
    }
    return { error: formatAttachError(result.msg) };
  }
  void respawned;
  return {};
}

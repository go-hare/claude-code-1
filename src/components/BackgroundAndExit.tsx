/**
 * Official Gan / BackgroundAndExit — on /exit when a session can be
 * backgrounded, hand the transcript to the daemon job dispatcher and exit.
 *
 * densable 2.1.211 **hNo** order (critical — not u4d):
 *   1. CAo(tasks) → collect checkpoint (detach shells)
 *   2. if checkpoint: r=randomUUID(); mkdir jobDir=dc(r.slice(0,8));
 *      Jlr(adopt) + checkpointAgents  (catch → r=undefined, spawn continues)
 *   3. yNo spawn with providedSessionId=r + replyOnResume=isMidTurn
 *   4. ok → if (t && r) disown; fail → if (r) abandon
 *
 * Local: ensureDaemonRunning → collectPortableCheckpoint → writeAdoptJson
 * (CAo payload as-is; NOT writeExitHandoffAdopt/u4d origin:"exit") →
 * submitDispatch({ providedSessionId, resumeSessionId, --reply-on-resume }).
 *
 * Do NOT use DetachedEngine / `claude -p "" --resume ... --fork-session` here —
 * that leaves orphan print-mode children on Windows.
 */
import React, { useEffect, useRef } from 'react';
import { Box, Text } from '@anthropic/ink';
import {
  canBackgroundSession,
  deriveBackgroundSeed,
  formatBgHints,
  type BackgroundSeedMessage,
} from '../utils/bgSessionHelpers.js';
import { settleBackgroundSeedName } from '../utils/bgJobNameSettle.js';
import { getOriginalCwd, getSessionId, isSessionPersistenceDisabled } from '../bootstrap/state.js';
import { requestBgDetach } from '../daemon/rendezvousServer.js';
import { logEvent } from '../services/analytics/index.js';
import { isBgSession } from '../utils/concurrentSessions.js';
import { isEnvTruthy } from '../utils/envUtils.js';
import { gracefulShutdown } from '../utils/gracefulShutdown.js';
import { isRestrictedSession, restrictedSpawnEnv } from '../utils/restricted.js';
import { shouldSkipPromptHistory, isBgExitHandoffDisabled } from '../utils/residualFinalEnvGates.js';
import { formatSessionFrameLiveCopy } from '../utils/bgCheckpoint.js';

type Props = {
  messages: readonly BackgroundSeedMessage[];
  /** Official 2.1.335 (#60): pre-`/background` leaf message UUID for parent transcript snapshot. */
  leafUuid?: string;
  isMidTurn?: boolean;
  responseStreaming?: boolean;
  onDone: (message?: string) => void;
  /** Official 2.1.325 (#2292): called when moving to background is refused, returning to exit dialog with focus on Stay. */
  onRefused?: (reason: string) => void;
  /**
   * Optional AppState.tasks snapshot (or getter) for official CAo/hNo exit
   * handoff adopt.json write. When omitted, only submitDispatch runs.
   */
  getTasks?: () => Record<string, unknown> | null | undefined;
};

/**
 * Official 2.1.333 (#203) `Rin` / `CLAUDE_BG_LAUNCH_MODEL_REQUEST`:
 * Preserve whether the session started via `--model default` or a stepped-down
 * family alias so a backgrounded or woken worker does not fail with a model
 * error when the resolved concrete model is unavailable to the account.
 */
export function resolveBackgroundLaunchModelRequest(opts?: {
  override?: string | null;
  initialModel?: string | null;
  envRequest?: string | undefined;
}): string | undefined {
  const envReq = opts?.envRequest ?? process.env.CLAUDE_BG_LAUNCH_MODEL_REQUEST;
  if (envReq?.trim()) {
    return envReq.trim();
  }
  const override = opts?.override;
  if (override === null) {
    return 'default';
  }
  if (typeof override === 'string') {
    const trimmed = override.trim().toLowerCase();
    if (trimmed === 'default' || ['sonnet', 'opus', 'haiku', 'fable'].includes(trimmed.replace(/\[1m\]$/i, ''))) {
      return override.trim();
    }
  }
  if (opts?.initialModel === null) {
    return 'default';
  }
  return undefined;
}

/**
 * Official 2.1.332 (#69): Do not pass `--resume <sessionId> --fork-session`
 * when moving an empty session (no messages / no transcript file on disk yet)
 * to the background — otherwise the spawned worker fails with
 * "Couldn't load transcript from file".
 */
export function resolveBackgroundResumeSessionId(
  sessionId: string | undefined,
  messages: readonly unknown[],
  transcriptExists?: boolean,
): string | undefined {
  if (!sessionId) return undefined;
  if (transcriptExists === true) return sessionId;
  if (transcriptExists === false) return undefined;
  return messages.length > 0 ? sessionId : undefined;
}

export type BackgroundExitArgOptions = {
  /** Official fOo replyOnResume — true when exiting mid-turn. */
  replyOnResume?: boolean;
  /** Official always pairs --fork-session with --resume (default true). */
  forkSession?: boolean;
};

/** Build portable bg-start argv for exit handoff (official dOo/fOo subset). */
export function buildBackgroundExitArgs(
  seed: { intent: string; name?: string },
  sessionId: string | null | undefined,
  opts: BackgroundExitArgOptions = {},
): string[] {
  const args: string[] = [];
  // Print mode required for DetachedEngine (no TTY). Empty prompt is fine with
  // --resume — the child continues the transcript; intent is only fallback.
  if (sessionId) {
    args.push('-p', '', '--resume', sessionId);
    if (opts.forkSession !== false) {
      args.push('--fork-session');
    }
    if (opts.replyOnResume) {
      args.push('--reply-on-resume');
    }
  } else {
    args.push('-p', seed.intent || '(backgrounded)');
  }
  if (seed.name) {
    args.push('--name', seed.name);
  }
  return args;
}

/**
 * Official 2.1.352 (#286): user-facing error when attempting to move a session
 * to the background whose conversation was never saved to disk.
 */
export const UNSAVED_SESSION_BACKGROUND_ERROR =
  "Can't move to the background. This session isn't fully saved to disk. Run /export to keep a copy.";

export const PERSISTENCE_DISABLED_BACKGROUND_ERROR =
  "Can't move to the background. This session isn't being saved, so there's nothing to resume.";

/**
 * Official 2.1.352 (#286): verify that the session transcript has actually been
 * materialized and written to disk (non-empty file, persistence not disabled,
 * and transcript writer not degraded) before moving to the background.
 */
export async function checkSessionTranscriptSavedForBackground(
  sessionId: string | undefined,
): Promise<{ ok: true; transcriptPath: string } | { ok: false; error: string }> {
  if (isSessionPersistenceDisabled()) {
    return { ok: false, error: PERSISTENCE_DISABLED_BACKGROUND_ERROR };
  }
  if (!sessionId) {
    return { ok: false, error: UNSAVED_SESSION_BACKGROUND_ERROR };
  }
  try {
    const { existsSync, statSync } = await import('fs');
    const { getTranscriptPathForSession, getTranscriptWriterDegraded } = await import('../utils/sessionStorage.js');
    if (getTranscriptWriterDegraded()) {
      return { ok: false, error: UNSAVED_SESSION_BACKGROUND_ERROR };
    }
    const transcriptPath = getTranscriptPathForSession(sessionId);
    if (!transcriptPath || !existsSync(transcriptPath)) {
      return { ok: false, error: UNSAVED_SESSION_BACKGROUND_ERROR };
    }
    const st = statSync(transcriptPath);
    if (st.size <= 0) {
      return { ok: false, error: UNSAVED_SESSION_BACKGROUND_ERROR };
    }
    return { ok: true, transcriptPath };
  } catch {
    return { ok: false, error: UNSAVED_SESSION_BACKGROUND_ERROR };
  }
}

export type ExitBackgroundHandoffResult =
  | {
      ok: true;
      short: string;
      sessionId: string;
      adopted: boolean;
      /** densable rM — monitors not moved when adopt write failed. */
      frameLiveLost: number;
      /** densable rM / jXt adopted_frame_live when adopt write kept M. */
      adopted_frame_live: number;
    }
  | {
      ok: false;
      error: string;
      /** densable rM — exitsAfterward always true on this host. */
      frameLiveLost: number;
      refusedUnsaved?: boolean;
    };

/**
 * densable hNo portable body (without process exit):
 *   CAo → Jlr(+checkpointAgents) → yNo → disown|abandon
 *
 * Pure async helper so order can be unit-tested without Ink.
 */
export async function runExitBackgroundHandoff(input: {
  seed: { intent: string; name?: string };
  /** Current REPL session to resume/fork. */
  resumeSessionId?: string;
  /** Official 2.1.335 (#60): pre-`/background` leaf message UUID to anchor the forked snapshot. */
  leafUuid?: string;
  isMidTurn?: boolean;
  tasks?: Record<string, unknown> | null;
  cwd?: string;
  /**
   * Official 2.1.352 (#286): when true (the session has conversation messages
   * in memory), refuse moving to the background if the transcript was never
   * saved to disk instead of silently dropping `resumeSessionId` and losing the
   * conversation.
   */
  requireSavedTranscript?: boolean;
}): Promise<ExitBackgroundHandoffResult> {
  // Official 2.1.352 (#286): flush and verify the conversation is actually
  // saved on disk BEFORE checkpointing/disowning/spawning so an unsaved
  // session stays open untouched and explains why.
  if (input.requireSavedTranscript) {
    try {
      const { flushSessionStorage } = await import('../utils/sessionStorage.js');
      await Promise.race([
        flushSessionStorage(),
        new Promise<void>(resolve => {
          const t = setTimeout(resolve, 2000);
          t.unref?.();
        }),
      ]);
    } catch {
      /* best-effort flush before checking disk */
    }
    const savedCheck = await checkSessionTranscriptSavedForBackground(input.resumeSessionId);
    if (!savedCheck.ok) {
      return {
        ok: false,
        refusedUnsaved: true,
        error: savedCheck.error,
        frameLiveLost: 0,
      };
    }
  }

  const seed = await settleBackgroundSeedName({
    intent: input.seed.intent,
    name: input.seed.name,
  });
  const { ensureDaemonRunning } = await import('../daemon/installPrompt.js');
  // densable: lifecycle log-only; no install prompt mid exit handoff.
  const daemon = await ensureDaemonRunning({
    forceTransient: true,
    mayPromptInstall: false,
  });
  if (!daemon.ok) {
    return {
      ok: false,
      error: `Failed to background session: ${daemon.reason ?? 'daemon unavailable'}`,
      frameLiveLost: 0,
    };
  }

  const { getJobDirPath } = await import('../daemon/jobState.js');
  const { collectPortableCheckpoint, writeAdoptJson, abandonCheckpointShells, reapNonHandoffTasks, adoptTelemetry } =
    await import('../utils/bgCheckpoint.js');

  const typedTasks = (input.tasks ?? null) as Parameters<typeof collectPortableCheckpoint>[0]['tasks'] | null;

  // densable CAo: always filter zI().filter(lWe) session crons — cron-only
  // sessions must still write adopt checkpoint (do not hard-code cron: []).
  const { getSessionCronTasks } = await import('../bootstrap/state.js');
  const sessionCrons = getSessionCronTasks().map(t => ({
    id: t.id,
    cron: t.cron,
    prompt: t.prompt,
    createdAt: t.createdAt,
    recurring: t.recurring,
    agentId: t.agentId,
  }));

  // densable CAo — null only when no eligible shells/agents/workflows/cron
  let collected: ReturnType<typeof collectPortableCheckpoint> | null | undefined = collectPortableCheckpoint({
    tasks: typedTasks ?? {},
    cron: sessionCrons,
    detachShells: true,
  });

  // densable hNo: if (t) { r = randomUUID(); o=dc(r.slice(0,8)); mkdir +
  // Jlr(t.payload) + checkpointAgents } — CAo payload as-is (NOT u4d).
  // Always write adopt into the NEW job dir for r so it matches yNo
  // providedSessionId (do not reuse CLAUDE_JOB_DIR — gold always dc(short)).
  let providedSessionId: string | undefined;
  let adoptWriteOk = false;

  if (collected) {
    const { randomUUID } = await import('crypto');
    providedSessionId = randomUUID();
    const short = providedSessionId.slice(0, 8);
    const jobDir = getJobDirPath(short);
    try {
      // densable: await Jlr(o, t.payload); await t.checkpointAgents(reg)
      // writeAdoptJson mkdir(jobDir) covers densable Zhr.mkdir
      await writeAdoptJson(jobDir, collected.payload);
      // densable CAo.checkpointAgents: workflow abort+zit, agent-owned shell
      // remove, agent abort, setImmediate + Gx transcript flush.
      // Parent is exiting — AppState remove/zit is best-effort no-op; flush Gx.
      const { flushSessionStorage } = await import('../utils/sessionStorage.js');
      await collected.checkpointAgents({
        removeTaskIds: () => {
          /* parent exiting */
        },
        markWorkflowPaused: () => {
          /* parent exiting — zit no-op */
        },
        flushAgentTranscripts: () => flushSessionStorage(),
      });
      adoptWriteOk = true;
    } catch {
      // densable: catch → r=void 0 (spawn still proceeds without provided id)
      providedSessionId = undefined;
      adoptWriteOk = false;
    }
  }

  // densable yNo: await Ca(Gx(), 2000, "flush timeout") before Fbe spawn —
  // unconditional transcript flush so forked resume sees parent mid-turn bytes.
  try {
    const { flushSessionStorage } = await import('../utils/sessionStorage.js');
    await Promise.race([
      flushSessionStorage(),
      new Promise<void>(resolve => {
        const t = setTimeout(resolve, 2000);
        t.unref?.();
      }),
    ]);
  } catch {
    /* best-effort Gx */
  }

  const { getInitialMainLoopModel, getMainLoopModelOverride } = await import('../bootstrap/state.js');
  const launchModelRequest = resolveBackgroundLaunchModelRequest({
    override: getMainLoopModelOverride(),
    initialModel: getInitialMainLoopModel(),
  });
  const baseReattachEnv = restrictedSpawnEnv();
  const reattachEnv = launchModelRequest
    ? { ...baseReattachEnv, CLAUDE_BG_LAUNCH_MODEL_REQUEST: launchModelRequest }
    : baseReattachEnv;

  // Official 2.1.332 (#69): verify the session transcript actually exists on
  // disk before passing `--resume <id> --fork-session`. Moving an empty
  // session to the background otherwise fails with "Couldn't load transcript
  // from file".
  // Official 2.1.335 (#60): when a pre-`/background` `leafUuid` is provided,
  // snapshot the parent transcript into `<jobDir>/parent-snapshot.jsonl` with
  // an explicit `{ type: 'last-prompt', sessionId, leafUuid, explicit: true }`
  // trailer so the forked worker resumes cleanly before `/background`.
  let effectiveResumeSessionId = input.resumeSessionId;
  let parentTranscriptPath: string | undefined;
  let snapshotJobShort: string | undefined;
  if (effectiveResumeSessionId) {
    try {
      const { existsSync } = await import('fs');
      const { getTranscriptPathForSession } = await import('../utils/sessionStorage.js');
      const transcriptPath = getTranscriptPathForSession(effectiveResumeSessionId);
      if (!transcriptPath || !existsSync(transcriptPath)) {
        effectiveResumeSessionId = undefined;
      } else {
        parentTranscriptPath = transcriptPath;
      }
    } catch {
      // Keep resumeSessionId when sessionStorage lookup is unavailable
    }
  }

  if (effectiveResumeSessionId && parentTranscriptPath && input.leafUuid) {
    const { buildExplicitLastPromptEntry, cleanupFailedParentSnapshot, snapshotParentTranscript } = await import(
      '../daemon/snapshotParentTranscript.js'
    );
    const explicitLastPrompt = buildExplicitLastPromptEntry(effectiveResumeSessionId, input.leafUuid);
    if (explicitLastPrompt) {
      if (!providedSessionId) {
        const { randomUUID } = await import('crypto');
        providedSessionId = randomUUID();
      }
      snapshotJobShort = providedSessionId.slice(0, 8);
      try {
        effectiveResumeSessionId = await snapshotParentTranscript({
          sourcePath: parentTranscriptPath,
          targetJobId: snapshotJobShort,
          required: [explicitLastPrompt],
        });
      } catch (err) {
        await cleanupFailedParentSnapshot(snapshotJobShort);
        const frameLiveLost = collected?.payload.frameLive?.length ?? 0;
        if (adoptWriteOk && collected) {
          try {
            abandonCheckpointShells(collected);
          } catch {
            /* best-effort */
          }
        }
        return {
          ok: false,
          error: `Couldn't fork — ${err instanceof Error ? err.message : String(err)}`,
          frameLiveLost,
        };
      }
    }
  }

  const { submitDispatch } = await import('../daemon/bgManager.js');
  try {
    const dispatch = await submitDispatch({
      intent: seed.intent,
      name: seed.name,
      cwd: input.cwd ?? getOriginalCwd(),
      source: 'exit',
      resumeSessionId: effectiveResumeSessionId,
      forkSession: Boolean(effectiveResumeSessionId),
      // densable yNo providedSessionId — job dir short matches spawn target
      providedSessionId,
      // leftover yNo inherit Yk() like official G9 / left-arrow
      extraArgs: [
        ...(input.isMidTurn ? ['--reply-on-resume'] : []),
        ...(isRestrictedSession() ? ['--restricted'] : []),
        ...(launchModelRequest ? ['--launch-model-request', launchModelRequest] : []),
      ],
      reattachEnv,
    });

    // densable: if (n.ok) { if (t && r) t.disown(reg) }
    // submitDispatch throws when control ack reports settled crashed/failed.
    if (adoptWriteOk && collected) {
      collected.disown({
        removeTaskIds: ids => {
          /* parent is exiting — AppState cleanup is best-effort no-op */
          void ids;
        },
      });
      try {
        reapNonHandoffTasks({
          tasks: typedTasks!,
          handoffTaskIds: collected.handoffTaskIds,
        });
      } catch {
        /* best-effort */
      }
    } else if (typedTasks) {
      // No portable handoff — still reap residual running work (Hen empty set)
      try {
        reapNonHandoffTasks({ tasks: typedTasks, handoffTaskIds: [] });
      } catch {
        /* best-effort */
      }
    }

    const frameLiveCount = collected?.payload.frameLive?.length ?? 0;
    return {
      ok: true,
      short: dispatch.short,
      sessionId: dispatch.sessionId,
      adopted: adoptWriteOk,
      // densable: frameLiveLost: M===void 0 ? v?.payload.frameLive?.length??0 : 0
      frameLiveLost: providedSessionId === undefined ? frameLiveCount : 0,
      // densable jXt(M?v?.payload:null).adopted_frame_live
      adopted_frame_live: providedSessionId ? adoptTelemetry(collected?.payload).adopted_frame_live : 0,
    };
  } catch (e) {
    // densable: if (r) t?.abandon() — only when adopt write succeeded
    // (providedSessionId / r was kept). Jlr fail clears r and does not abandon.
    if (adoptWriteOk && collected) {
      try {
        abandonCheckpointShells(collected);
      } catch {
        /* best-effort */
      }
    }
    if (snapshotJobShort) {
      try {
        const { cleanupFailedParentSnapshot } = await import('../daemon/snapshotParentTranscript.js');
        await cleanupFailedParentSnapshot(snapshotJobShort);
      } catch {
        /* best-effort */
      }
    }
    const Pe = collected?.payload.frameLive?.length ?? 0;
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      // densable: frameLiveLost: h.exitsAfterward ? Pe : 0 — this host always exits
      frameLiveLost: Pe,
    };
  }
}

export function BackgroundAndExit({
  messages,
  leafUuid,
  isMidTurn = false,
  onDone,
  onRefused,
  getTasks,
}: Props): React.ReactNode {
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    void (async () => {
      // Gold iEr: if(wt()) return s("tengu_background_already_bg",{}), r(), KW(), null
      if (isBgSession()) {
        logEvent('tengu_background_already_bg', {});
        onDone();
        requestBgDetach();
        return;
      }

      const cancelBgHandoffQuota = async () => {
        // densable CTo → Q6e(..., "background_handoff") cancel side-effect
        try {
          const { beginQuotaAutoResumeHandoff } = await import('../services/quotaAutoResume.js');
          beginQuotaAutoResumeHandoff('background_handoff');
        } catch {
          /* best-effort */
        }
      };

      const derived = deriveBackgroundSeed(messages, '');
      if (derived === null) {
        onDone('Nothing to background — exiting.');
        await cancelBgHandoffQuota();
        await gracefulShutdown(0, 'prompt_input_exit', {
          finalMessage: 'Nothing to background — exiting.',
        });
        return;
      }
      const seed = await settleBackgroundSeedName(derived);

      try {
        let sessionId: string | undefined;
        try {
          sessionId = getSessionId();
        } catch {
          sessionId = undefined;
        }

        await cancelBgHandoffQuota();

        const tasks = getTasks?.() ?? null;
        const result = await runExitBackgroundHandoff({
          seed: { intent: seed.intent, name: seed.name },
          resumeSessionId: sessionId,
          leafUuid,
          isMidTurn,
          tasks: tasks as Record<string, unknown> | null,
          cwd: getOriginalCwd(),
          requireSavedTranscript: true,
        });

        if (!result.ok) {
          // leftover 239 Q6e catch → kHe after _6i persist fail
          try {
            const { endQuotaAutoResumeHandoff } = await import('../services/quotaAutoResume.js');
            endQuotaAutoResumeHandoff();
          } catch {
            /* best-effort */
          }
          const failCopy =
            result.error +
            formatSessionFrameLiveCopy({
              ok: false,
              frameLiveLost: result.frameLiveLost,
            });
          if (onRefused) {
            onRefused(failCopy);
            return;
          }
          // Official 2.1.352 (#286): if refused because the session was never
          // saved to disk, keep the session open and report why — never exit.
          if (result.refusedUnsaved) {
            onDone(failCopy);
            return;
          }
          onDone(failCopy);
          await gracefulShutdown(0, 'prompt_input_exit', {
            finalMessage: failCopy,
          });
          return;
        }

        const hint = formatBgHints(result.short, undefined, seed.name ?? seed.intent);
        // densable rM(Kt) concat onto hDe(...) finalMessage
        const successCopy =
          hint +
          formatSessionFrameLiveCopy({
            ok: true,
            frameLiveLost: result.frameLiveLost,
            adopted_frame_live: result.adopted_frame_live,
          });
        onDone(successCopy);
        // Official Cs(..., {suppressResumeHint:true, finalMessage})
        await gracefulShutdown(0, 'prompt_input_exit', {
          suppressResumeHint: true,
          finalMessage: successCopy,
        });
      } catch (e) {
        await cancelBgHandoffQuota();
        try {
          const { endQuotaAutoResumeHandoff } = await import('../services/quotaAutoResume.js');
          endQuotaAutoResumeHandoff();
        } catch {
          /* leftover 239 Q6e catch kHe */
        }
        const err = e instanceof Error ? e.message : String(e);
        onDone(err);
        await gracefulShutdown(0, 'prompt_input_exit', { finalMessage: err });
      }
    })();
  }, [messages, leafUuid, isMidTurn, onDone, getTasks]);

  return (
    <Box>
      <Text dimColor>Moving to background…</Text>
    </Box>
  );
}

/**
 * Official nOo gate for exit / session-background UI.
 * Mapping (2.1.210):
 *   kk()  → BG_SESSIONS feature already gated by caller + residual handoff env
 *   Xi()  → isBgSession()
 *   A$()  → isSessionPersistenceDisabled() / shouldSkipPromptHistory()
 *   Kfo() → !CLAUDE_DISABLE_ADOPT
 *   s1t() → deriveBackgroundSeed(...)
 */
export function canOfferBackgroundAndExit(messages: readonly BackgroundSeedMessage[]): boolean {
  if (isBgExitHandoffDisabled()) return false;
  // featureEnabled is true here because callers already guard with feature('BG_SESSIONS').
  return canBackgroundSession(messages, {
    featureEnabled: true,
    isBgSession: isBgSession(),
    skipHistory: shouldSkipPromptHistory() || isSessionPersistenceDisabled(),
    adoptDisabled: isEnvTruthy(process.env.CLAUDE_DISABLE_ADOPT),
  });
}

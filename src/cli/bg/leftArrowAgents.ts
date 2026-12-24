/**
 * Official Sj4 densable — left-arrow open AgentsView from REPL.
 *
 * Flow (2.1.211 aAf):
 *   seed → hcn/A8q write job (cwd=worktreePath, worktree meta when created)
 *   → adopt.json prefill (portable bgCheckpoint; heavy task carry optional)
 *   → bridge flush + teardown({skipArchive})
 *   → ky6/submitDispatch with rit() CLAUDE_BRIDGE_REATTACH_* env
 *   → mount FleetView with CLAUDE_AGENTS_SELECT = short
 */

import { randomUUID } from 'crypto'
import { copyFile, mkdir, rm } from 'fs/promises'
import { dirname } from 'path'
import {
  deriveBackgroundSeed,
  seedForLeftArrow,
  type BackgroundSeedMessage,
} from './helpers.js'
import { settleBackgroundSeedName } from './jobNameSettle.js'
import {
  readBgJobState,
  writeA8qJobState,
  writeBgJobState,
} from '../../daemon/jobState.js'
import {
  getOriginalCwd,
  getSessionId,
  isSessionPersistenceDisabled,
} from '../../bootstrap/state.js'
import { formatLeftArrowStrandedQueuedMessage } from '../../utils/leftArrowConfirm.js'
import {
  getCurrentSessionTitle,
  getTranscriptPathForSession,
} from '../../utils/sessionStorage.js'
import { asSessionId } from '../../types/ids.js'
import { getCurrentWorktreeSession } from '../../utils/worktree.js'
import { getScreenReaderChildEnv } from '../../utils/screenReaderGate.js'
import {
  clearBridgeSessionMeta,
  getPersistedBridgeSession,
  type PersistedBridgeSession,
} from '../../bridge/bridgeSessionMeta.js'
import {
  getReplBridgeHandle,
  takeLeftArrowBridgeHandle,
} from '../../bridge/replBridgeHandle.js'
import {
  abandonCheckpointShells,
  adoptTelemetry,
  buildAdoptWritePayload,
  buildMidTurnPrefill,
  countUndisclosedFrameLive,
  emptyCheckpointPayload,
  enrichShellsWithProcStart,
  PREFILL_MAX_CHARS,
  runLeftArrowPostAdoptCheckpoint,
  takeLeftArrowCheckpointLive,
  type BgCheckpointPayload,
  writeAdoptJson,
} from '../../utils/bgCheckpoint.js'
import {
  isRestrictedSession,
  restrictedSpawnEnv,
} from '../../utils/restricted.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { getFleetNeedsInputNudgeSnapshot } from '../../utils/fleetNeedsInputNudge.js'
import {
  type BridgeReattachOwnerMeta,
  type BridgeSessionOwnerPointer,
  buildBridgeReattachEnv,
  carryTaskListToFork,
  resolveBridgeReattachOwnerMeta,
} from '../../utils/leftArrowAgentsCore.js'

export {
  type BridgeReattachOwnerMeta,
  type BridgeSessionOwnerPointer,
  buildBridgeReattachEnv,
  carryTaskListToFork,
  resolveBridgeReattachOwnerMeta,
}

export type LeftArrowOpenResult =
  | { ok: true; short: string; sessionId: string }
  | { ok: false; error: string }

/** densable: bg session ← is detach-only; qpe must not run vHy. */
export function isLeftArrowDaemonDetachOnly(
  backend: string | undefined = process.env.CLAUDE_BG_BACKEND,
): boolean {
  return backend === 'daemon'
}

/**
 * densable kEo after qpe already ran vHy. Unmount cleanup may have rewritten
 * wXr; re-clear before FleetView so the parent cannot reattach the child's
 * rit session (228 #5).
 */
export function clearBridgeSessionMetaAfterQpeHandoff(
  alreadyOpened: LeftArrowOpenResult | undefined | null,
): void {
  if (alreadyOpened) clearBridgeSessionMeta()
}

export type LeftArrowOpenOptions = {
  /** Official Sj4 `z` — haiku/AI title when seed has no name. */
  haikuTitle?: string | null
  sessionTitle?: string | null
  agentColor?: string
  /** Queued messages that cannot move to the background (dse). */
  strandedQueuedCount?: number
  /**
   * Official aAf via — idle-fork | abort-then-fork | defer-then-fork.
   * Prefill only when abort-then-fork + partial text (portable gate).
   */
  via?: string
  /**
   * densable Mu `confirmedInterstitial` — LAc abandon summary was non-empty
   * when the user confirmed backgrounding (or false when no LAc).
   */
  confirmedInterstitial?: boolean
  /** densable Mu deferWaitMs — ms spent waiting in defer-then-fork before handoff. */
  deferWaitMs?: number
  /** densable Mu deferCapFired — true when tengu_defer_cap_ms timer upgraded path. */
  deferCapFired?: boolean
  /** densable Mu g8.inflightCount — tte(tasks).count at handoff. */
  inflightCount?: number
  /** densable Mu g8.inflightKinds — tte kinds (analytics via l4 join). */
  inflightKinds?: string[]
  /** densable Mu g8.restartableCount */
  restartableCount?: number
  /** densable Mu g8.partialChars — open-assistant + stream char count. */
  partialChars?: number
  /** Streaming partial assistant text for mid-turn prefill. */
  partialText?: string | null
  boundaryUuid?: string
  /**
   * Official 2.1.352 (#286): when true, verify the session transcript actually
   * exists on disk (after flushing) before moving a non-empty conversation to
   * the background.
   */
  requireSavedTranscript?: boolean
  /** Live agents count — official skips prefill when agents present. */
  agentsCount?: number
  /** Optional cron/shell checkpoint payload (heavy task carry). */
  checkpoint?: {
    shells?: unknown[]
    cron?: Array<{
      id: string
      cron: string
      prompt: string
      createdAt?: number
      recurring?: boolean
      agentId?: string
      kind?: string
    }>
    agents?: unknown[]
    workflows?: unknown[]
    /** densable Prs payload.frameLive */
    frameLive?: Array<{ slug: string; writtenAtMs: number; title?: string }>
  }
  /**
   * densable vHy T = h8e(S) — live monitor slugs at handoff for
   * undisclosed_frame_live. Tip: collectFrameLiveMonitorSlugs at REPL press.
   */
  liveMonitorSlugs?: string[]
  /** Official aAf → hcn sessionPermissionRules. */
  sessionPermissionRules?: { allow: string[]; deny: string[] }
  /** Official aAf → hcn memoryToggledOff. */
  memoryToggledOff?: boolean
  /**
   * densable aAf `replyOnResume` — spawn with `--reply-on-resume` and
   * lengthen bridge flush cap to 5s (default 2s).
   */
  replyOnResume?: boolean
  /**
   * densable aAf `abortAfterFlush` — query AbortController. After bridge
   * teardown, session-storage flush (2s cap); after spawn kickoff, abort
   * with reason `"background"` (official J0("background")).
   */
  abortAfterFlush?: AbortController
}

/**
 * densable left-arrow reattach capture after REPL unmount.
 *
 * Live handle is preferred; when cleanup already nulled the global pointer,
 * use the pre-unmount stashed handle (caller) and/or process meta from
 * `getPersistedBridgeSession()` (host_exit cleanup stamps CXr before teardown).
 * Never invent a bridge id when both are absent.
 */
export function resolveLeftArrowBridgeReattachCapture(
  bridge:
    | {
        bridgeSessionId?: string | null
        noHistoryBackfill?: boolean
        outboundOnly?: boolean
        sessionGroupingId?: string
        getLastSequenceNum?: () => number
        getSSESequenceNum?: () => number
      }
    | null
    | undefined,
  owner: PersistedBridgeSession | BridgeSessionOwnerPointer | null | undefined,
): {
  bridgeSessionId: string | undefined
  seq: number | undefined
  grouping: string | undefined
  outboundOnly: boolean | undefined
  ownerMeta: BridgeReattachOwnerMeta
} {
  const bridgeSessionId =
    (bridge?.bridgeSessionId ? bridge.bridgeSessionId : undefined) ??
    (owner && 'id' in owner && owner.id ? owner.id : undefined)
  const seqFromBridge =
    bridge?.getLastSequenceNum?.() ?? bridge?.getSSESequenceNum?.()
  const seq =
    typeof seqFromBridge === 'number'
      ? seqFromBridge
      : owner && 'seq' in owner && typeof owner.seq === 'number'
        ? owner.seq
        : undefined
  const grouping =
    bridge?.sessionGroupingId ??
    (owner && 'groupingId' in owner ? owner.groupingId : undefined)
  // Synthetic handle when live/stashed missing but process meta has id —
  // so q5o ownerMatches can still pass OWNER_* (not force NO_BACKFILL).
  const handleLike =
    bridge != null && bridge.bridgeSessionId
      ? {
          bridgeSessionId: bridge.bridgeSessionId,
          noHistoryBackfill: bridge.noHistoryBackfill,
        }
      : bridgeSessionId
        ? {
            bridgeSessionId,
            noHistoryBackfill:
              owner && 'noHistoryBackfill' in owner
                ? owner.noHistoryBackfill
                : undefined,
          }
        : null
  return {
    bridgeSessionId,
    seq,
    grouping,
    outboundOnly: bridge?.outboundOnly,
    ownerMeta: resolveBridgeReattachOwnerMeta(handleLike, owner),
  }
}

/** densable aAf bridge flush cap (ms) when not replyOnResume. */
export const BRIDGE_FLUSH_CAP_MS = 2000
/** densable aAf bridge flush cap (ms) when replyOnResume. */
export const BRIDGE_FLUSH_CAP_REPLY_ON_RESUME_MS = 5000
/** densable aAf session-storage flush cap when abortAfterFlush (ms). */
export const SESSION_FLUSH_CAP_MS = 2000

/**
 * densable bridge flush timeout: replyOnResume → 5s else 2s.
 */
export function bridgeFlushCapMs(replyOnResume?: boolean): number {
  return replyOnResume
    ? BRIDGE_FLUSH_CAP_REPLY_ON_RESUME_MS
    : BRIDGE_FLUSH_CAP_MS
}

/**
 * densable nzu(je, tl) — idle-fork replyOnResume when turn-start snapshot
 * still prefixes current messages and only non-user/assistant rows were
 * appended since (no new user/assistant turn content).
 */
export function shouldReplyOnIdleFork(
  snap: { length: number; uuid?: string } | null | undefined,
  messages: readonly { type?: string; uuid?: string }[],
): boolean {
  if (snap == null || snap.length < 1 || snap.length > messages.length) {
    return false
  }
  if (messages[snap.length - 1]?.uuid !== snap.uuid) {
    return false
  }
  for (let i = snap.length; i < messages.length; i++) {
    const t = messages[i]?.type
    if (t === 'user' || t === 'assistant') return false
  }
  return true
}

async function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  label: string,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      p,
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), ms)
        timer.unref?.()
      }),
    ])
  } catch {
    return undefined
  } finally {
    if (timer) clearTimeout(timer)
  }
  void label
}

/**
 * densable jo: attach telemetryMessage when object is extensible and field free.
 * Swallows assign failures (same as official).
 */
export function attachErrorTelemetryMessage(
  error: object,
  telemetryMessage: string,
): void {
  try {
    if (!('telemetryMessage' in error) && Object.isExtensible(error)) {
      Object.assign(error, { telemetryMessage })
    }
  } catch {
    /* densable jo swallows */
  }
}

/**
 * densable yNo reason suffix from err.code when it looks like a Node system code
 * (`_p`: /^[A-Z][A-Z0-9_]{0,63}$/), else `spawn_failed_unknown`.
 */
export function spawnFailReasonFromError(err: unknown): string {
  const code =
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined
  if (code && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) {
    return `spawn_failed_${code}`
  }
  return 'spawn_failed_unknown'
}

/**
 * densable aAf yNo fail branch gate:
 *   reason undefined | spawn_failed_unknown | spawn_failed_ERR_* → xe
 *   else → C warn
 * Note: spawn_failed_ENOENT (plain system codes) is **warn**, not xe.
 */
export function isBackgroundSpawnLogErrorReason(reason?: string): boolean {
  return (
    reason === undefined ||
    reason === 'spawn_failed_unknown' ||
    reason.startsWith('spawn_failed_ERR_')
  )
}

/**
 * densable aAf yNo fail branch:
 *   logError path → xe(jo(Error(`background spawn failed: ${error}`), telemetry))
 *   else → C(…, {level:"warn"})
 *
 * Local: logError ≈ xe; logForDebugging warn ≈ C. No UI toast (official none).
 */
export function reportBackgroundSpawnFail(
  errorText: string,
  reason?: string,
): void {
  if (isBackgroundSpawnLogErrorReason(reason)) {
    const err = new Error(`background spawn failed: ${errorText}`)
    attachErrorTelemetryMessage(
      err,
      `background spawn failed: ${reason ?? 'unclassified'}`,
    )
    logError(err)
    return
  }
  logForDebugging(`background spawn failed: ${errorText}`, { level: 'warn' })
}

/** densable left-arrow fail detail when adopt delayed expire / retry. */
export const LEFT_ARROW_SPAWN_FAIL_RETRY_DETAIL =
  "couldn't start in the background \u2014 press Enter to retry"

/**
 * densable yNo fail branch when `!x.ok && left_arrow && providedSessionId &&
 * resumeTranscript && !x.alive`:
 *   copy resume jsonl → fork session jsonl
 *   patch job state failed/idle + linkScanPath + respawnFlags
 *   → We("repl_background_fork","queued_for_later")
 *
 * Returns true when job is kept for Enter-to-retry (do NOT rm job dir).
 * densable short_alive skips this (`!x.alive` gate).
 */
export async function tryQueueLeftArrowSpawnFail(opts: {
  short: string
  providedSessionId: string
  resumeSessionId: string
  respawnFlags?: string[]
}): Promise<boolean> {
  const state = readBgJobState(opts.short)
  if (!state) return false
  const src = getTranscriptPathForSession(opts.resumeSessionId)
  const dest = getTranscriptPathForSession(opts.providedSessionId)
  try {
    await mkdir(dirname(dest), { recursive: true })
    await copyFile(src, dest)
    writeBgJobState(opts.short, {
      ...state,
      state: 'failed',
      tempo: 'idle',
      needs: undefined,
      block: undefined,
      inFlight: undefined,
      detail: LEFT_ARROW_SPAWN_FAIL_RETRY_DETAIL,
      linkScanPath: dest,
      respawnFlags: opts.respawnFlags ?? state.respawnFlags ?? [],
      updatedAt: new Date().toISOString(),
    })
    return true
  } catch (err) {
    logError(err)
    // densable: copy/rm fail → I=false, drop linkScanPath file best-effort
    await rm(dest, { force: true }).catch(() => {})
    return false
  }
}

/**
 * densable left_arrow fail telemetry:
 *   queued → We / tengu_feature_sad queued_for_later
 *   else → me / tengu_feature_bad spawn_failed
 */
export function reportLeftArrowSpawnFailOutcome(queued: boolean): void {
  if (queued) {
    logEvent('tengu_feature_sad', {
      feature_name:
        'repl_background_fork' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      error_code:
        'queued_for_later' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  } else {
    logEvent('tengu_feature_bad', {
      feature_name:
        'repl_background_fork' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      error_code:
        'spawn_failed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  }
}

/**
 * Official Sj4/aAf body (without process.exit). Returns short/sessionId for FleetView.
 * Spawn is fire-and-forget like official ky6().then(...).
 */
export async function openAgentsViaLeftArrow(
  messages: readonly BackgroundSeedMessage[],
  options?: LeftArrowOpenOptions,
): Promise<LeftArrowOpenResult> {
  if ((options?.strandedQueuedCount ?? 0) > 0) {
    return {
      ok: false,
      error: formatLeftArrowStrandedQueuedMessage(
        options!.strandedQueuedCount!,
      ),
    }
  }
  let resumeSessionId: string | undefined
  try {
    resumeSessionId = getSessionId()
  } catch {
    resumeSessionId = undefined
  }

  // Handoff requires a resumable session. Without resumeSessionId we cannot
  // submitDispatch — must not checkpoint/disown (would kill agents with no
  // worker to resume them) and must not report ok.
  if (!resumeSessionId) {
    try {
      takeLeftArrowCheckpointLive()
    } catch {
      /* best-effort — drop stashed CAo without abort */
    }
    return {
      ok: false,
      error:
        'Cannot open agents — no active session id; background handoff requires a resumable session.',
    }
  }

  const sessionTitle =
    options?.sessionTitle ??
    getCurrentSessionTitle(asSessionId(resumeSessionId))

  // Official Sj4: Vy6 non-null + persistence disabled → refuse.
  // Empty conversation (Vy6 null) still opens agents.
  // densable aAf: return error string only — do NOT checkpoint/disown (would
  // abort live agents with no fork to resume). Drop stashed CAo like the
  // !resumeSessionId / job-state write-fail paths.
  const hasConversationSeed =
    deriveBackgroundSeed(messages, '', {
      sessionTitle,
      sessionAiTitle: options?.haikuTitle,
      agentColor: options?.agentColor,
    }) !== null

  if (isSessionPersistenceDisabled() && hasConversationSeed) {
    try {
      takeLeftArrowCheckpointLive()
    } catch {
      /* best-effort — drop stashed CAo without abort */
    }
    return {
      ok: false,
      error:
        'Cannot open agents — session persistence is disabled, so this conversation cannot be backgrounded.',
    }
  }

  // Official 2.1.352 (#286): refuse moving to the background if a non-empty
  // conversation was never saved to disk (or transcript writes degraded),
  // keeping the foreground session open and explaining why.
  if (hasConversationSeed && options?.requireSavedTranscript) {
    try {
      const {
        flushSessionStorage,
        getTranscriptPathForSession,
        getTranscriptWriterDegraded,
      } = await import('../../utils/sessionStorage.js')
      await withTimeout(
        flushSessionStorage(),
        SESSION_FLUSH_CAP_MS,
        'flush timeout',
      )
      const { existsSync, statSync } = await import('fs')
      const transcriptPath = getTranscriptPathForSession(resumeSessionId)
      const savedOnDisk =
        !getTranscriptWriterDegraded() &&
        Boolean(transcriptPath) &&
        existsSync(transcriptPath) &&
        statSync(transcriptPath).size > 0
      if (!savedOnDisk) {
        try {
          takeLeftArrowCheckpointLive()
        } catch {
          /* best-effort — drop stashed CAo without abort */
        }
        return {
          ok: false,
          error:
            "Can't move to the background. This session isn't fully saved to disk. Run /export to keep a copy.",
        }
      }
    } catch {
      try {
        takeLeftArrowCheckpointLive()
      } catch {
        /* best-effort — drop stashed CAo without abort */
      }
      return {
        ok: false,
        error:
          "Can't move to the background. This session isn't fully saved to disk. Run /export to keep a copy.",
      }
    }
  }

  const seed = await settleBackgroundSeedName(
    seedForLeftArrow(messages, {
      sessionTitle,
      haikuTitle: options?.haikuTitle,
      agentColor: options?.agentColor,
    }),
  )

  // Official A8q: always allocate a fresh job session id.
  const providedSessionId = randomUUID()

  // Official: cwd = worktreePath ?? originalCwd; worktree meta only when created
  // (not mere enter-existing). Local: creationDurationMs is set on create, unset
  // on enterExistingWorktreeSession / restore.
  const wt = getCurrentWorktreeSession()
  const cwd = wt?.worktreePath ?? getOriginalCwd()
  const createdWorktree = Boolean(wt && wt.creationDurationMs !== undefined)
  const worktree = createdWorktree
    ? {
        path: wt!.worktreePath,
        branch: wt!.worktreeBranch,
        hookBased: wt!.hookBased ?? false,
        originCwd: wt!.originalCwd,
      }
    : undefined

  // Live global may already be null (REPL unmount → useReplBridge host_exit).
  // Prefer live, then pre-unmount stash, then process meta (CXr) for rit env.
  const bridge = getReplBridgeHandle() ?? takeLeftArrowBridgeHandle()
  const persisted = getPersistedBridgeSession()
  const { bridgeSessionId, seq, grouping, outboundOnly, ownerMeta } =
    resolveLeftArrowBridgeReattachCapture(bridge, persisted)
  // densable q5o(S, sEe()) — owner mismatch forces NO_BACKFILL so child
  // reattach cannot leak title/history into the connected RC session (#5).
  const reattachEnv = buildBridgeReattachEnv(bridgeSessionId, {
    seq,
    outboundOnly,
    grouping,
    ...ownerMeta,
  })

  let short: string
  let jobDir: string
  try {
    ;({ short, jobDir } = writeA8qJobState({
      sessionId: providedSessionId,
      cwd,
      intent: seed.intent ?? '',
      name: seed.name,
      nameSource: seed.nameSource,
      detail: seed.detail,
      color: seed.color,
      resumeSessionId,
      worktree,
      bridgeSessionId,
      bridgeOutboundOnly: reattachEnv
        ? reattachEnv.CLAUDE_BRIDGE_REATTACH_OUTBOUND_ONLY === '1'
        : undefined,
      bridgeSessionSeq: seq,
      // densable hcn bridgeSessionGroupingId for rit n on worker respawn
      bridgeSessionGroupingId: grouping,
      bridgeOwnerAccountUuid: ownerMeta.ownerAccountUuid,
      bridgeOwnerOrganizationUuid: ownerMeta.ownerOrganizationUuid,
      bridgeNoHistoryBackfill: ownerMeta.noHistoryBackfill,
      sessionPermissionRules: options?.sessionPermissionRules,
      memoryToggledOff: options?.memoryToggledOff,
    }))
  } catch (e) {
    // densable: job-state write failed before handoff — drop stashed CAo
    // without checkpointAgents/disown so session cron/agents stay in parent.
    try {
      const { takeLeftArrowCheckpointLive } = await import(
        '../../utils/bgCheckpoint.js'
      )
      takeLeftArrowCheckpointLive()
    } catch {
      /* best-effort */
    }
    return {
      ok: false,
      error: `Cannot open agents — ${e instanceof Error ? e.message : String(e)}`,
    }
  }

  // Official pqb: copy task-list files from resume session → new fork session
  // (capped; best-effort; skip when CLAUDE_CODE_TASK_LIST_ID is set or ids match).
  if (resumeSessionId) {
    try {
      await carryTaskListToFork(providedSessionId, resumeSessionId)
    } catch {
      // ignore — spawn still proceeds
    }
  }

  // Official aAf: write adopt.json (checkpoint + optional mid-turn prefill)
  // before bridge teardown / spawn. Keep payload for abandon on spawn fail.
  // Official wraps Jlr + checkpointAgents + disown in one try — write fail
  // skips abort so agents keep running (catch sets y=null).
  let writtenCheckpoint: BgCheckpointPayload | undefined
  let adoptWriteOk = false
  // densable B / W — mid-turn prefill object (has_prefill = B !== undefined)
  const prefill = buildMidTurnPrefill({
    via: options?.via,
    partialText: options?.partialText,
    boundaryUuid: options?.boundaryUuid,
    // Handle may be null after unmount; process-meta / stashed id still means
    // RC is live and mid-turn prefill must stay off (same as densable bridge gate).
    bridgeActive: Boolean(bridgeSessionId),
    agentsCount: options?.agentsCount ?? options?.checkpoint?.agents?.length,
  })
  try {
    const base = emptyCheckpointPayload()
    if (options?.checkpoint) {
      // Official fDs: attach procStart (Ex/lstart) identity before adopt write.
      base.shells = await enrichShellsWithProcStart(
        options.checkpoint.shells ?? [],
      )
      base.cron = options.checkpoint.cron ?? []
      if (options.checkpoint.agents?.length) {
        base.agents = options.checkpoint.agents
      }
      if (options.checkpoint.workflows?.length) {
        base.workflows = options.checkpoint.workflows
      }
      if (options.checkpoint.frameLive?.length) {
        base.frameLive = options.checkpoint.frameLive
      }
    }
    const payload = buildAdoptWritePayload({ base, prefill })
    // Always write baseline adopt.json so job dir has a checkpoint surface
    // (even empty shells/cron) — matches official Jlr write when y||w.
    if (
      prefill ||
      (options?.checkpoint &&
        ((options.checkpoint.shells?.length ?? 0) > 0 ||
          (options.checkpoint.cron?.length ?? 0) > 0 ||
          (options.checkpoint.agents?.length ?? 0) > 0 ||
          (options.checkpoint.workflows?.length ?? 0) > 0 ||
          (options.checkpoint.frameLive?.length ?? 0) > 0))
    ) {
      writtenCheckpoint = await writeAdoptJson(jobDir, payload)
    } else {
      // Nothing to write — still treat as ok so post-adopt cleanup can run
      // when a live CAo was stashed (empty snapshot case).
      writtenCheckpoint = payload
    }
    adoptWriteOk = true
  } catch {
    // Official: Jlr fail → no checkpointAgents/disown (agents stay alive).
    if (options?.checkpoint) {
      writtenCheckpoint = {
        writtenAtMs: Date.now(),
        shells: options.checkpoint.shells ?? [],
        cron: options.checkpoint.cron ?? [],
        agents: options.checkpoint.agents,
        workflows: options.checkpoint.workflows,
        frameLive: options.checkpoint.frameLive,
      }
    }
    adoptWriteOk = false
  }

  if (adoptWriteOk) {
    // Official aAf after Jlr: await y.checkpointAgents(reg); y.disown(reg).
    // Live handle was stashed by REPL before unmount (abort closures valid).
    try {
      await runLeftArrowPostAdoptCheckpoint()
    } catch {
      /* best-effort */
    }
  } else {
    // Drop stashed CAo without abort — official catch leaves y=null.
    takeLeftArrowCheckpointLive()
  }

  // densable vHy @ 326172369 — tengu_open_agents_via_left after adopt attempt.
  // Lrs ≈ adoptTelemetry (incl. adopted_frame_live). On adopt fail gold sets
  // Y then wipes to 0 → adopted_frame_live/undisclosed_frame_live both 0.
  {
    const wasEmpty =
      deriveBackgroundSeed(messages, '', {
        sessionTitle,
        sessionAiTitle: options?.haikuTitle,
        agentColor: options?.agentColor,
      }) === null
    const partialRaw = (options?.partialText ?? '').trimEnd()
    const hasPrefill = prefill !== undefined
    const nudge = getFleetNeedsInputNudgeSnapshot()
    const liveSlugs = options?.liveMonitorSlugs
      ? new Set(options.liveMonitorSlugs)
      : undefined
    let adoptedFrameLive = adoptTelemetry(writtenCheckpoint).adopted_frame_live
    let undisclosedFrameLive = countUndisclosedFrameLive(
      writtenCheckpoint?.frameLive,
      liveSlugs,
    )
    if (!adoptWriteOk) {
      // densable catch: Y=frameLive.length; if Y>0&&!Q → Y=0; then
      // adopted_frame_live:Y, undisclosed: Y===0?0:I → both 0.
      adoptedFrameLive = 0
      undisclosedFrameLive = 0
    }
    const adopted = adoptTelemetry(writtenCheckpoint)
    logEvent('tengu_open_agents_via_left', {
      was_empty: wasEmpty,
      nudge_active: nudge !== undefined && nudge.needsInput > 0,
      nudge_needs_input_count: nudge?.needsInput ?? 0,
      via: (options?.via ?? 'idle-fork') as never,
      confirmed_interstitial: options?.confirmedInterstitial ?? false,
      inflight_count: options?.inflightCount ?? 0,
      inflight_kinds: ([...(options?.inflightKinds ?? [])].sort().join(',') ||
        undefined) as never,
      restartable_count: options?.restartableCount ?? 0,
      partial_chars: options?.partialChars ?? 0,
      has_prefill: hasPrefill,
      has_boundary_uuid: hasPrefill && options?.boundaryUuid !== undefined,
      prefill_truncated: partialRaw.length > PREFILL_MAX_CHARS,
      defer_wait_ms: options?.deferWaitMs ?? 0,
      defer_cap_fired: options?.deferCapFired ?? false,
      adopted_shells: adopted.adopted_shells,
      adopted_agents: adopted.adopted_agents,
      adopted_workflows: adopted.adopted_workflows,
      adopted_cron: adopted.adopted_cron,
      adopted_frame_live: adoptedFrameLive,
      undisclosed_frame_live: undisclosedFrameLive,
    })
  }

  // Official aAf: bridge flush (capped; 5s when replyOnResume) +
  // teardown({skipArchive:true}) before spawn.
  if (bridge) {
    if (bridge.flush) {
      await withTimeout(
        bridge.flush(),
        bridgeFlushCapMs(options?.replyOnResume),
        'bridge flush',
      )
    }
    try {
      await bridge.teardown({ skipArchive: true })
    } catch {
      // ignore
    }
  }
  // densable useReplBridge Rt&&!Be → kEo: left-arrow child has rit env;
  // drop process-local wXr so parent re-init cannot reattach the same Se.
  // Clear even when only process meta supplied the id (handle already null).
  if (bridgeSessionId) {
    clearBridgeSessionMeta()
  }

  // densable yNo: await Ca(Gx(), 2000, "flush timeout") UNCONDITIONAL before
  // Fbe spawn (idle-fork and abort-then-fork). Local previously only flushed
  // when abortAfterFlush was set — idle left-arrow missed mid-turn bytes.
  try {
    const { flushSessionStorage } = await import(
      '../../utils/sessionStorage.js'
    )
    await withTimeout(
      flushSessionStorage(),
      SESSION_FLUSH_CAP_MS,
      'flush timeout',
    )
  } catch {
    /* best-effort */
  }

  const abandonOnSpawnFail = (): void => {
    // Official CAo.abandon: kill detached shell pids when fork spawn fails.
    if (writtenCheckpoint) {
      abandonCheckpointShells(writtenCheckpoint)
      return
    }
    if (options?.checkpoint?.shells?.length) {
      abandonCheckpointShells({
        writtenAtMs: Date.now(),
        shells: options.checkpoint.shells,
        cron: options.checkpoint.cron ?? [],
        agents: options.checkpoint.agents,
        workflows: options.checkpoint.workflows,
      })
    }
  }

  // densable yNo: eit(pNo(w)) → store non-resume/session-id flags for Enter retry.
  // Local launch already encodes --resume/--fork; respawnFlags carry extras only.
  const leftArrowRespawnFlags = options?.replyOnResume
    ? ['--reply-on-resume']
    : []

  // Official ky6 fire-and-forget; on failure densable yNo may queue_for_later
  // (copy transcript + failed job) instead of rm when !alive.
  // densable gate: left_arrow && providedSessionId && resume && !x.alive
  // short_alive (alive:true) must NOT queue — session already running.
  // resumeSessionId is required (early return above); always dispatch.
  void (async () => {
    const handleSpawnFail = async (
      errorText: string,
      reason?: string,
      /** densable x.alive — short already running skips queue_for_later */
      alreadyAlive?: boolean,
    ): Promise<void> => {
      // densable M("tengu_background_spawn_failed",{})
      logEvent('tengu_background_spawn_failed', {})
      // densable: !x.alive required for queue; short_alive → spawn_failed only
      let queued = false
      if (!alreadyAlive) {
        queued = await tryQueueLeftArrowSpawnFail({
          short,
          providedSessionId,
          resumeSessionId,
          respawnFlags: leftArrowRespawnFlags,
        })
      }
      if (!queued) {
        abandonOnSpawnFail()
        // densable short_alive keeps job dir (attach target); only rm when
        // queue failed / soft fail without alive worker.
        if (!alreadyAlive) {
          await rm(jobDir, { recursive: true, force: true }).catch(() => {})
        }
      }
      // densable: if(I) We queued_for_later else me spawn_failed
      reportLeftArrowSpawnFailOutcome(queued)
      reportBackgroundSpawnFail(errorText, reason)
    }

    try {
      const { ensureDaemonRunning } = await import(
        '../../daemon/installPrompt.js'
      )
      // densable: lifecycle is log-only (no stderr). mayPromptInstall false —
      // install Dialog would corrupt frozen alt-screen after REPL unmount.
      const daemon = await ensureDaemonRunning({
        forceTransient: true,
        mayPromptInstall: false,
      })
      if (!daemon.ok) {
        // densable: no {ok,reason} from yNo here — map soft daemon fail via
        // reason text; non-spawn_failed_* → warn path after promote unknown.
        const text =
          typeof daemon.reason === 'string' && daemon.reason.length > 0
            ? daemon.reason
            : 'daemon not running'
        // Soft probe fails are not Node ERR_* — use unknown so xe/logError fires
        // (matches densable unclassified / spawn_failed_unknown severity).
        // alive undefined → !alive → may queue.
        await handleSpawnFail(text, 'spawn_failed_unknown', false)
        return
      }
      const { submitDispatch } = await import('../../daemon/bgManager.js')
      const {
        CLAUDE_BG_CARRIED_PROMPTS_SHA256_ENV,
        formatCronCarryNote,
        hashCarriedPrompts,
      } = await import('../../daemon/bgWorker.js')
      let carriedAgentsJson: string | undefined
      if (options?.checkpoint?.agents && options.checkpoint.agents.length > 0) {
        const { buildBackgroundHandoffState } = await import(
          '../../tasks/LocalAgentTask/LocalAgentTask.js'
        )
        const handoffTasks: Record<
          string,
          {
            id: string
            type: 'local_agent'
            status: 'running' | 'completed' | 'failed' | 'killed'
            description: string
            isBackgrounded: boolean
          }
        > = {}
        for (const a of options.checkpoint.agents) {
          const entry =
            a && typeof a === 'object'
              ? (a as {
                  agentId?: string
                  id?: string
                  description?: string
                  status?: 'running' | 'completed' | 'failed' | 'killed'
                })
              : {}
          const id = entry.agentId ?? entry.id ?? ''
          if (!id) continue
          handoffTasks[id] = {
            id,
            type: 'local_agent',
            status: entry.status ?? 'running',
            description: entry.description ?? '',
            isBackgrounded: true,
          }
        }
        carriedAgentsJson = JSON.stringify(
          buildBackgroundHandoffState(handoffTasks),
        )
      }
      const cronCarryNote =
        options?.checkpoint?.cron && options.checkpoint.cron.length > 0
          ? formatCronCarryNote(options.checkpoint.cron)
          : undefined
      await submitDispatch({
        intent: seed.intent ?? '',
        name: seed.name,
        cwd,
        source: 'left_arrow',
        resumeSessionId,
        forkSession: true,
        providedSessionId,
        isolation: worktree ? 'worktree' : undefined,
        worktree: worktree ? { path: worktree.path } : undefined,
        reattachEnv: {
          ...reattachEnv,
          ...restrictedSpawnEnv(),
          ...getScreenReaderChildEnv(),
          ...(seed.intent && seed.intent.trim()
            ? {
                [CLAUDE_BG_CARRIED_PROMPTS_SHA256_ENV]: hashCarriedPrompts([
                  seed.intent,
                ]),
              }
            : {}),
          ...(carriedAgentsJson
            ? { CLAUDE_BG_BACKGROUND_HANDOFF: carriedAgentsJson }
            : {}),
          ...(cronCarryNote
            ? { CLAUDE_BG_CRON_CARRY_NOTE: cronCarryNote }
            : {}),
        },
        // densable yNo: ...c?.replyOnResume?["--reply-on-resume"]:[]
        // official G9: ...Yk()&&{dispatchExtraArgs:["--restricted"]}
        extraArgs: [
          ...(options?.replyOnResume ? ['--reply-on-resume'] : []),
          ...(isRestrictedSession() ? ['--restricted'] : []),
        ],
        // Official BF_: CLAUDE_BG_SESSION_PERMISSION_RULES / MEMORY_TOGGLED_OFF
        sessionPermissionRules: options?.sessionPermissionRules,
        memoryToggledOff: options?.memoryToggledOff,
      })
    } catch (err) {
      // densable yNo: x.alive from BF_ short_alive — gate queue on !alive
      const alreadyAlive =
        typeof err === 'object' &&
        err !== null &&
        'alive' in err &&
        (err as { alive?: unknown }).alive === true
      await handleSpawnFail(
        errorMessage(err),
        spawnFailReasonFromError(err),
        alreadyAlive,
      )
    }
  })()

  // densable aAf: after yNo fire-and-forget kickoff —
  //   a?.abortAfterFlush?.abort(J0("background"))
  // J0 caches DOMException AbortError("background") so Yqe m()/RT matches.
  if (options?.abortAfterFlush) {
    const { createAbortErrorReason } = await import(
      '../../utils/abortController.js'
    )
    options.abortAfterFlush.abort(createAbortErrorReason('background'))
  }

  return { ok: true, short, sessionId: providedSessionId }
}

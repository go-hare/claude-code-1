import { stringWidth } from '@anthropic/ink';
import type { SessionEntry } from '../../cli/bg/engine.js';
import type { BgJobState } from '../../daemon/jobState.js';
import { patchSessionByPid } from '../../utils/concurrentSessions.js';
import { getCwd } from '../../utils/cwd.js';
import { getBootstrapSession, getBootstrapSessionHost, HostSlot, RootSessionSlot } from '../../utils/sessionRoot.js';
import {
  fleetLiveStatus,
  type FleetPendingJob,
  type FleetRemoteJob,
  type FleetStatuses,
} from '../fleetView/fhFields.js';
import { serializeFleetDispatchDefaults, type FleetDispatchDefaults } from '../fleetView/fleetDispatchDefaults.js';
import {
  buildCustomGroupModeFlatRows,
  buildDirectoryModeFlatRows,
  buildStateModeFlatRows,
  deriveBand,
  FLEET_STATE_GROUP_LABELS,
  fleetHeaderBudget,
  fleetUpExtraArgs,
  fleetXfaListEstimate,
  simpleStatusBand,
  terminalHolderOf,
  type FleetFlatRow,
  type FleetStateGroup,
} from '../fleetView/helpers.js';
import type { AgentViewSessionState, GroupMode } from './types.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const REFRESH_INTERVAL_MS = 3000;
/** Official `Oy` when `Z` is false — `nt=Z?xe:Oy`. */
export const EMPTY_REMOTE_JOBS: FleetRemoteJob[] = [];

/**
 * Official 2.1.354 (#47): locate a pinned reply-box target session in
 * `flatRows` (or fall back to `sessions`) after the session list re-sorts so
 * the reply box stays open and delivers input to the originally selected
 * session instead of closing or targeting a different row.
 */
export function resolvePinnedReplySession(
  pinnedSessionId: string | null,
  flatRows: readonly FleetFlatRow[],
  sessions: readonly SessionEntry[],
  fallbackSession: SessionEntry | undefined,
): { session: SessionEntry | undefined; rowIndex: number } {
  if (!pinnedSessionId) {
    return { session: fallbackSession, rowIndex: -1 };
  }
  const rowIndex = flatRows.findIndex(
    r =>
      (r.kind === 'job' || r.kind === 'earlier') &&
      (r.session.sessionId === pinnedSessionId || r.session.short === pinnedSessionId),
  );
  if (rowIndex >= 0) {
    const row = flatRows[rowIndex];
    if (row && (row.kind === 'job' || row.kind === 'earlier')) {
      return { session: row.session, rowIndex };
    }
  }
  const bySessions = sessions.find(s => s.sessionId === pinnedSessionId || s.short === pinnedSessionId);
  return { session: bySessions, rowIndex: -1 };
}

const agentViewStateBySession = new RootSessionSlot<AgentViewSessionState>(() => ({
  forceFreshNextShort: null,
  restartOfferedJobId: null,
  deadEpochOfferedJobId: null,
  deadEpochOfferedAt: 0,
  deadEpochGoneJobId: null,
}));

export function getAgentViewSessionState(): AgentViewSessionState {
  return agentViewStateBySession.of(getBootstrapSession());
}

export const FLEET_RESTART_OFFER_MSG =
  "Press enter again to restart this session — it isn't responding (its conversation is saved and resumes).";
export const FLEET_RESTART_STOP_UNCONFIRMED_MSG =
  "Press enter to try the restart again — couldn't stop the unresponsive session yet (the background service may be restarting).";

export const AUTO_RELAUNCH_MIN_INTERVAL_MS = 30_000;

export const AGENT_VIEW_EMPTY_HEADING = 'Nothing running in the background.';
export const AGENT_VIEW_EMPTY_SUBTITLE =
  'Hand off a task and it keeps working while you do something else \u2014 even if you close this terminal.';
/** Official P9H when origin session is in the list (arrowRight, not left). */
const REPL_HINT =
  'Press \u2192 to return to your session anytime. Type a task below to dispatch a session alongside it. Sessions keep running even after you close the terminal';
const REPL_HINT_VIA_LEFT_SUFFIX = ' \u2014 run `claude agents` to manage them';
export const ORIGIN_MOVED_BANNER =
  'Your conversation moved to the background — enter opens it · esc returns to it · ctrl+c twice quits';

export const RESERVED_GROUP_NAMES = new Set(['pinned', '(ungrouped)', 'ungrouped', 'earlier', 'past']);
export const DISPATCH_PLACEHOLDER = 'describe a task for a new session';
/** Official Hre — custom-group bucket for jobs with no group. */
export const UNGROUPED_LABEL = '(ungrouped)';

/** densable eSo — prompt-composer quit tokens (not bash). */
export const FLEET_QUIT_TOKENS = new Set(['exit', 'quit', ':q', ':q!', ':wq', ':wq!']);

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control chars
const CONTROL_CHAR_RE = /[\x00-\x1f]/g;

/** Official 2.1.323 (#2129): AgentView double-Esc clear + ctrl+y restore helpers. */
export const AGENT_VIEW_ESC_CLEAR_HINT = 'Esc again to clear';
export const AGENT_VIEW_RESTORE_HINT = 'Cleared · ctrl+y to restore';
export const AGENT_VIEW_ESC_CLEAR_TIMEOUT_MS = 1000;
export const AGENT_VIEW_RESTORE_HINT_TIMEOUT_MS = 5000;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export function getAgentViewUnavailableSlashHint(
  commandName: string,
  defaultToAgentsView: boolean | undefined,
): string {
  return commandName === 'config' && defaultToAgentsView === true
    ? 'Run /config in a session. /config defaultToAgentsView=false stops opening here'
    : `/${commandName} isn't available in agent view — open a session and run it there`;
}

export function findNonHeaderRowIndex(rows: ReadonlyArray<{ kind: string }>, preferredIndex: number): number {
  if (rows.length === 0) return 0;
  const clamped = Math.max(0, Math.min(preferredIndex, rows.length - 1));
  if (rows[clamped]?.kind !== 'header') return clamped;
  for (let i = clamped - 1; i >= 0; i--) {
    if (rows[i]?.kind !== 'header') return i;
  }
  for (let i = clamped + 1; i < rows.length; i++) {
    if (rows[i]?.kind !== 'header') return i;
  }
  return clamped;
}

/**
 * Combine AgentView CLI dispatch defaults with interactive `/model`, `/effort`,
 * and `/fast` session overrides so every spawn/relaunch path honors them.
 */
export function buildFleetSessionExtraArgs(opts: {
  dispatchDefaults?: FleetDispatchDefaults;
  dispatchExtraArgs?: readonly string[];
  sessionModel?: string;
  sessionEffort?: string;
  sessionFastMode?: boolean;
}): {
  effectiveDefaults: FleetDispatchDefaults | undefined;
  relaunchExtraArgs: string[];
  spawnExtraArgs: string[];
} {
  const effectiveDefaults: FleetDispatchDefaults | undefined =
    opts.sessionModel === undefined && opts.sessionEffort === undefined
      ? opts.dispatchDefaults
      : {
          ...opts.dispatchDefaults,
          ...(opts.sessionModel !== undefined ? { model: opts.sessionModel } : {}),
          ...(opts.sessionEffort !== undefined ? { effort: opts.sessionEffort } : {}),
        };

  const relaunchExtraArgs = fleetUpExtraArgs(opts.dispatchExtraArgs);
  if (opts.sessionFastMode !== undefined) {
    let mergedInlineSettings = false;
    for (let i = 0; i < relaunchExtraArgs.length; i++) {
      const arg = relaunchExtraArgs[i]!;
      if (arg === '--settings' && i + 1 < relaunchExtraArgs.length) {
        const val = relaunchExtraArgs[i + 1]!.trim();
        if (val.startsWith('{') && val.endsWith('}')) {
          try {
            const parsed = JSON.parse(val) as Record<string, unknown>;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              relaunchExtraArgs[i + 1] = JSON.stringify({
                ...parsed,
                fastMode: opts.sessionFastMode,
              });
              mergedInlineSettings = true;
              break;
            }
          } catch {
            // Fall through and append a separate --settings JSON arg
          }
        }
      } else if (arg.startsWith('--settings=')) {
        const val = arg.slice('--settings='.length).trim();
        if (val.startsWith('{') && val.endsWith('}')) {
          try {
            const parsed = JSON.parse(val) as Record<string, unknown>;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              relaunchExtraArgs[i] = `--settings=${JSON.stringify({ ...parsed, fastMode: opts.sessionFastMode })}`;
              mergedInlineSettings = true;
              break;
            }
          } catch {
            // Fall through
          }
        }
      }
    }
    if (!mergedInlineSettings) {
      relaunchExtraArgs.push('--settings', JSON.stringify({ fastMode: opts.sessionFastMode }));
    }
  }

  return {
    effectiveDefaults,
    relaunchExtraArgs,
    spawnExtraArgs: [...serializeFleetDispatchDefaults(effectiveDefaults), ...relaunchExtraArgs],
  };
}

/**
 * Stable identity key for tracking pinned sessions across refreshes.
 */
export function pinnedSessionKey(session: SessionEntry): string {
  return session.short ?? session.sessionId ?? '';
}

/**
 * Find the first previously-pinned live (`pid > 0`) session that genuinely vanished
 * without being deleted, archived, unpinned, or a `pid === 0` startup placeholder.
 */
export function findPinnedSessionToAutoRelaunch(opts: {
  previousPinned: ReadonlyMap<string, SessionEntry>;
  currentSessions: readonly SessionEntry[];
  userRemovedIds: ReadonlySet<string>;
  deletedJobIds: ReadonlySet<string>;
  deletedSessionIds: ReadonlySet<string>;
}): SessionEntry | null {
  const { previousPinned, currentSessions, userRemovedIds, deletedJobIds, deletedSessionIds } = opts;
  const currentByKey = new Map<string, SessionEntry>();
  const currentLivePids = new Set<number>();
  for (const s of currentSessions) {
    const key = pinnedSessionKey(s);
    if (key) currentByKey.set(key, s);
    if (s.pid > 0) currentLivePids.add(s.pid);
  }
  for (const [key, prevSession] of previousPinned) {
    if (!prevSession.pinned || prevSession.archived || prevSession.pid <= 0) continue;
    const sid = prevSession.sessionId;
    if (
      userRemovedIds.has(key) ||
      deletedJobIds.has(key) ||
      (sid !== undefined && (userRemovedIds.has(sid) || deletedSessionIds.has(sid)))
    ) {
      continue;
    }
    // If the session is still present (even with updated PID, unpinned, or archived), do not respawn.
    if (currentByKey.has(key)) continue;
    if (currentLivePids.has(prevSession.pid)) continue;
    return prevSession;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Job label — official DC6 (jobLabel) + 2.1.333 (#231) WeakMap cache `bl`
// ---------------------------------------------------------------------------

/** Official 2.1.333 (#231) `bl` — cache derived short label per job object so
 * listed sessions with very long prompts don't re-scan on every keystroke. */
const jobLabelCache = new WeakMap<BgJobState, { intent: string; label: string }>();

/**
 * Official 2.1.333 (#233) `jhn()` / `Ap()` — suppress continuous voice-recording
 * cursor animation in screen reader mode or when `prefersReducedMotion` is set.
 */
export function shouldAnimateAgentViewVoiceCursor(opts: {
  voiceState: string;
  prefersReducedMotion?: boolean;
  isScreenReaderActive?: boolean;
}): boolean {
  if (opts.prefersReducedMotion || opts.isScreenReaderActive) {
    return false;
  }
  return opts.voiceState === 'recording';
}

export function computeJobLabel(job: BgJobState, currentSessionId?: string): string {
  if (job.name) return job.name.replace(CONTROL_CHAR_RE, '').replace(/\s+/g, ' ').trim();

  const rawIntent = job.intent || '';
  const cached = jobLabelCache.get(job);
  if (cached !== undefined && cached.intent === rawIntent) {
    return cached.label;
  }

  // Extract up to 4 whitespace-delimited words without scanning megabytes of prompt text.
  const words: string[] = [];
  let current = '';
  for (let i = 0; i < rawIntent.length; i++) {
    const code = rawIntent.charCodeAt(i);
    if (code <= 0x1f) {
      if (code === 0x09 || code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d) {
        if (current) {
          words.push(current);
          current = '';
          if (words.length >= 4) break;
        }
      }
      continue;
    }
    const ch = rawIntent[i]!;
    if (ch === ' ' || /\s/.test(ch)) {
      if (current) {
        words.push(current);
        current = '';
        if (words.length >= 4) break;
      }
    } else {
      current += ch;
    }
  }
  if (current && words.length < 4) {
    words.push(current);
  }

  if (words.length === 0) {
    if (currentSessionId && (job.sessionId === currentSessionId || job.resumeSessionId === currentSessionId)) {
      return 'current session';
    }
    if (job.template === 'bg' && job.state === 'working') return 'new session';
    return job.template.replace(CONTROL_CHAR_RE, '').replace(/\s+/g, ' ').trim() || 'new session';
  }

  const maxLen = 25;
  const short = words.length > 3 ? `${words.slice(0, 3).join(' ')}\u2026` : words.join(' ');
  const label = short.length <= maxLen ? short : `${short.slice(0, maxLen - 1)}\u2026`;
  jobLabelCache.set(job, { intent: rawIntent, label });
  return label;
}

// ---------------------------------------------------------------------------
// PR auto-detection (rate-limited)
// ---------------------------------------------------------------------------

const prCheckCacheByHost = new HostSlot<Map<number, number>>(() => new Map()); // pid -> last check timestamp
const PR_CHECK_INTERVAL_MS = 60_000; // Only check once per minute per session

/**
 * Derive a display name from the intent string (official: DC6).
 * Takes first 3 words, truncates to 25 chars.
 */
function deriveNameFromIntent(intent: string): string {
  if (!intent) return 'new session';
  const cleaned = intent
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control chars
    .replace(/[\x00-\x1f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').filter(Boolean);
  if (words.length === 0) return 'new session';
  const name = words.length > 3 ? `${words.slice(0, 3).join(' ')}\u2026` : words.join(' ');
  return name.length > 25 ? `${name.slice(0, 24)}\u2026` : name;
}

async function detectPrForSession(session: SessionEntry): Promise<void> {
  const prCheckCache = prCheckCacheByHost.of(getBootstrapSessionHost());
  const lastCheck = prCheckCache.get(session.pid) ?? 0;
  if (Date.now() - lastCheck < PR_CHECK_INTERVAL_MS) return;
  prCheckCache.set(session.pid, Date.now());

  try {
    const { fetchPrStatus } = await import('../../utils/ghPrStatus.js');
    const pr = await fetchPrStatus();
    if (pr) {
      await patchSessionByPid(session.pid, {
        prNumber: pr.number,
      });
    }
  } catch {
    // Silently ignore — PR detection is best-effort
  }
}

/**
 * Severity for multi-PR review aggregation (higher = worse / more attention).
 * Used so a fleet row with several PRs surfaces the worst review band, not only
 * the first child's state.
 */
export function prReviewStateSeverity(state: SessionEntry['prReviewState'] | undefined): number {
  switch (state) {
    case 'changes_requested':
      return 4;
    case 'pending':
      return 3;
    case 'draft':
      return 2;
    case 'approved':
      return 1;
    default:
      return 0;
  }
}

/** Pick the worst review state among a list (undefined loses to any known). */
export function worstPrReviewState(
  states: ReadonlyArray<SessionEntry['prReviewState'] | undefined>,
): SessionEntry['prReviewState'] | undefined {
  let best: SessionEntry['prReviewState'] | undefined;
  let bestScore = 0;
  for (const s of states) {
    const score = prReviewStateSeverity(s);
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  return best;
}

/**
 * Send a reply to a blocked session via UDS messaging.
 * The target session's onEnqueue callback will fire, enqueuing the reply
 * as a prompt into its message queue.
 */
export async function sendReplyToSession(
  session: SessionEntry | undefined,
  text: string,
  opts?: { nextTurn?: boolean },
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!session) {
    return { ok: false, error: 'No session selected' };
  }
  if (opts?.nextTurn && session.short) {
    try {
      const { sendControlRequest } = await import('../../daemon/controlSocket.js');
      const res = await sendControlRequest({
        proto: 1,
        op: 'reply',
        short: session.short,
        text,
        nextTurn: true,
      } as never);
      if (res.ok) return { ok: true };
      return {
        ok: false,
        error: typeof res.error === 'string' && res.error ? res.error : 'Reply failed',
      };
    } catch (e) {
      return { ok: false, error: `Reply failed: ${(e as Error).message}` };
    }
  }
  if (!session.messagingSocketPath) {
    const short = session.short ?? session.sessionId?.slice(0, 8) ?? '?';
    return {
      ok: false,
      error: `Cannot reply to ${short}: no messaging socket (attach with Enter and type there)`,
    };
  }
  try {
    const { sendToUdsSocket } = await import('../../utils/udsClient.js');
    await sendToUdsSocket(session.messagingSocketPath, text);
    return { ok: true };
  } catch (e) {
    const { logForDebugging } = await import('../../utils/debug.js');
    const msg = (e as Error).message;
    logForDebugging(`[agentView] reply failed: ${msg}`);
    return { ok: false, error: `Reply failed: ${msg}` };
  }
}

export function truncateFromStart(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (stringWidth(text) <= maxWidth) return text;
  if (maxWidth === 1) return '…';
  let acc = '';
  let used = 0;
  const chars = [...text];
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i]!;
    const w = stringWidth(ch);
    if (used + w + 1 > maxWidth) break;
    acc = ch + acc;
    used += w;
  }
  return `…${acc}`;
}

export function stepAgentViewEscapeDraft(params: {
  simpleView: boolean;
  queryIsFilter: boolean;
  dispatchInput: string;
  currentHint: string | null;
}): {
  action: 'arm' | 'clear';
  killedText: string | null;
  nextHint: string | null;
} {
  const { simpleView, queryIsFilter, dispatchInput, currentHint } = params;
  if (simpleView) {
    return { action: 'clear', killedText: null, nextHint: null };
  }
  if (queryIsFilter) {
    return {
      action: 'clear',
      killedText: dispatchInput || null,
      nextHint: null,
    };
  }
  if (!dispatchInput) {
    return { action: 'clear', killedText: null, nextHint: null };
  }
  if (currentHint === AGENT_VIEW_ESC_CLEAR_HINT) {
    return {
      action: 'clear',
      killedText: dispatchInput,
      nextHint: AGENT_VIEW_RESTORE_HINT,
    };
  }
  return {
    action: 'arm',
    killedText: null,
    nextHint: AGENT_VIEW_ESC_CLEAR_HINT,
  };
}

export function restoreAgentViewKilledDraft(currentInput: string, killedDraft: string): string {
  return currentInput ? `${currentInput}${killedDraft}` : killedDraft;
}

// ---------------------------------------------------------------------------
// Derived session filtering, grouping & flat-row builders
// ---------------------------------------------------------------------------

export function filterAgentViewSessions(
  rawMainSessions: SessionEntry[],
  rawEarlierSessions: SessionEntry[],
  queryIsFilter: boolean,
  dispatchInput: string,
): { filtered: SessionEntry[]; earlierVisible: SessionEntry[] } {
  if (!queryIsFilter) {
    return { filtered: rawMainSessions, earlierVisible: rawEarlierSessions };
  }
  let templateFilter: string | undefined;
  let stateFilter: string | undefined;
  let nameFilter: string | undefined;
  let groupFilter: string | undefined;
  let outputFilter: string | undefined;
  const textTokens: string[] = [];
  for (const token of dispatchInput.trim().split(/\s+/)) {
    const lower = token.toLowerCase();
    const prefix = /^(?:[asong]:(?!\\))/i.test(token) ? lower[0] : undefined;
    const val = lower.slice(2);
    if (prefix === 'a') templateFilter = val || undefined;
    else if (prefix === 's') stateFilter = val || undefined;
    else if (prefix === 'n') nameFilter = val || undefined;
    else if (prefix === 'g') groupFilter = val || undefined;
    else if (prefix === 'o') outputFilter = val;
    else textTokens.push(token);
  }
  const textFilter = textTokens.join(' ').toLowerCase();
  const filtered = rawMainSessions.filter(s => {
    if (templateFilter && !(s.template ?? '').toLowerCase().startsWith(templateFilter)) return false;
    if (nameFilter && !(s.name ?? '').toLowerCase().includes(nameFilter)) return false;
    if (
      groupFilter &&
      !(s.group ?? '').toLowerCase().startsWith(groupFilter) &&
      !(s.pinned && 'pinned'.startsWith(groupFilter))
    ) {
      return false;
    }
    if (outputFilter !== undefined && !(s.lastMessage ?? '').toLowerCase().includes(outputFilter)) {
      return false;
    }
    if (stateFilter) {
      const band = deriveBand(s);
      const stateStr = (s.daemonState ?? s.status ?? '').toLowerCase();
      if (!stateStr.startsWith(stateFilter) && !band.startsWith(stateFilter)) {
        return false;
      }
    }
    if (textFilter) {
      const haystack = [s.name, s.lastMessage, s.waitingFor].filter(Boolean).join(' ').toLowerCase();
      if (!haystack.includes(textFilter)) return false;
    }
    return true;
  });
  const hasNonTextFilter = Boolean(templateFilter || stateFilter || groupFilter || outputFilter !== undefined);
  const earlierVisible = hasNonTextFilter
    ? []
    : rawEarlierSessions.filter(
        s =>
          (!textFilter || (s.name ?? '').toLowerCase().includes(textFilter)) &&
          (!nameFilter || (s.name ?? '').toLowerCase().includes(nameFilter)),
      );
  return { filtered, earlierVisible };
}

export function buildCwdGroups(
  mainSessions: SessionEntry[],
  groupMode: GroupMode,
): Array<[string, SessionEntry[]]> | null {
  if (groupMode !== 'directory') return null;
  const groups = new Map<string, SessionEntry[]>();
  const currentCwd = getCwd();
  for (const s of mainSessions) {
    const cwd = s.cwd || currentCwd;
    if (!groups.has(cwd)) groups.set(cwd, []);
    groups.get(cwd)!.push(s);
  }
  for (const [, items] of groups) {
    items.sort((a, b) => {
      const soA = a.sortOrder;
      const soB = b.sortOrder;
      if (soA !== undefined && soB !== undefined && soA !== soB) return soA - soB;
      if (soA !== undefined && soB === undefined) return -1;
      if (soA === undefined && soB !== undefined) return 1;
      return a.startedAt - b.startedAt;
    });
  }
  return [...groups.entries()].sort(([a], [b]) => {
    if (a === currentCwd) return -1;
    if (b === currentCwd) return 1;
    return a.localeCompare(b);
  });
}

export function buildCustomGroups(
  mainSessions: SessionEntry[],
  groupMode: GroupMode,
): Array<[string, SessionEntry[]]> | null {
  if (groupMode !== 'group') return null;
  const groups = new Map<string, SessionEntry[]>();
  for (const s of mainSessions) {
    const name = s.group?.trim() || UNGROUPED_LABEL;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(s);
  }
  for (const [, items] of groups) {
    items.sort((a, b) => {
      const soA = a.sortOrder;
      const soB = b.sortOrder;
      if (soA !== undefined && soB !== undefined && soA !== soB) return soA - soB;
      if (soA !== undefined && soB === undefined) return -1;
      if (soA === undefined && soB !== undefined) return 1;
      return a.startedAt - b.startedAt;
    });
  }
  return [...groups.entries()].sort(([a], [b]) => {
    if (a === UNGROUPED_LABEL) return 1;
    if (b === UNGROUPED_LABEL) return -1;
    return a.localeCompare(b);
  });
}

export function computeAgentViewHeaderBudget(opts: {
  simpleBuilt: { needsCount: number; liveCount: number } | null;
  groupMode: GroupMode;
  cwdGroups: Array<[string, SessionEntry[]]> | null;
  customGroups: Array<[string, SessionEntry[]]> | null;
  mainSessionsCount: number;
  termRows: number;
  pinnedCount: number;
  reviewCount: number;
  blockedCount: number;
  activeCount: number;
  doneCount: number;
  earlierCount: number;
  foldedGroups: ReadonlySet<string>;
}): { doneCap: number; compactHeader: boolean } {
  const {
    simpleBuilt,
    groupMode,
    cwdGroups,
    customGroups,
    mainSessionsCount,
    termRows,
    pinnedCount,
    reviewCount,
    blockedCount,
    activeCount,
    doneCount,
    earlierCount,
    foldedGroups,
  } = opts;
  if (simpleBuilt) {
    return fleetHeaderBudget(termRows, 1 + simpleBuilt.needsCount + simpleBuilt.liveCount);
  }
  if (groupMode === 'directory' && cwdGroups) {
    const t = fleetXfaListEstimate({
      mode: 'other',
      distinctGroupCount: cwdGroups.length,
      allJobs: mainSessionsCount,
    });
    return fleetHeaderBudget(termRows, t);
  }
  if (groupMode === 'group' && customGroups) {
    const t = fleetXfaListEstimate({
      mode: 'other',
      distinctGroupCount: customGroups.length,
      allJobs: mainSessionsCount,
    });
    return fleetHeaderBudget(termRows, t);
  }
  // state mode densable: non-done non-folded jobs + max(0, groups*2-1)
  // BF groups include pinned + eGo bands (review/blocked/working/done).
  const distinctGroupCount = [
    pinnedCount > 0,
    reviewCount > 0,
    blockedCount > 0,
    activeCount > 0,
    doneCount > 0 || earlierCount > 0,
  ].filter(Boolean).length;
  const visibleNonDoneJobs =
    (foldedGroups.has('pinned') ? 0 : pinnedCount) +
    (foldedGroups.has('review') ? 0 : reviewCount) +
    (foldedGroups.has('blocked') ? 0 : blockedCount) +
    (foldedGroups.has('working') ? 0 : activeCount);
  const t = fleetXfaListEstimate({
    mode: 'state',
    distinctGroupCount,
    visibleNonDoneJobs,
  });
  return fleetHeaderBudget(termRows, t);
}

export function computeSimpleWorkingCount(opts: {
  simpleBuilt: unknown;
  mainSessions: SessionEntry[];
  statuses: FleetStatuses;
  terminalHolders: ReadonlyMap<string, number>;
  pendings: FleetPendingJob[];
}): number {
  const { simpleBuilt, mainSessions, statuses, terminalHolders, pendings } = opts;
  if (!simpleBuilt) return 0;
  let working = 0;
  for (const s of mainSessions) {
    if (simpleStatusBand(s) !== 'live') continue;
    const ls = fleetLiveStatus(
      {
        id: s.short ?? '',
        state: {
          state: s.daemonState,
          tempo: s.tempo,
          sessionId: s.sessionId,
          resumeSessionId: s.resumeSessionId,
          template: s.template,
          respawnFlags: s.respawnFlags,
          backend: s.backend,
        },
      },
      {
        statuses,
        holders: terminalHolders,
        pendings,
        heldInTerminal:
          terminalHolderOf(
            {
              backend: s.backend,
              sessionId: s.sessionId,
              resumeSessionId: s.resumeSessionId,
            },
            terminalHolders,
          ) !== undefined,
      },
    );
    if (ls === 'busy' || ls === 'shell' || s.status === 'busy' || s.tempo === 'active') {
      working++;
    }
  }
  return working;
}

export function buildAgentViewFlatRows(opts: {
  simpleBuilt: { rows: FleetFlatRow[] } | null;
  groupMode: GroupMode;
  cwdGroups: Array<[string, SessionEntry[]]> | null;
  customGroups: Array<[string, SessionEntry[]]> | null;
  pinned: SessionEntry[];
  review: SessionEntry[];
  blocked: SessionEntry[];
  active: SessionEntry[];
  done: SessionEntry[];
  foldedGroups: ReadonlySet<string>;
  doneCap: number;
  doneCapExpanded: boolean;
  earlierSessions: SessionEntry[];
  earlierExpanded: boolean;
}): FleetFlatRow[] {
  const {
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
  } = opts;
  const appendEarlier = (rows: FleetFlatRow[]): FleetFlatRow[] => {
    if (earlierSessions.length === 0) return rows;
    rows.push({ kind: 'header', group: 'earlier' });
    if (!foldedGroups.has('earlier')) {
      if (earlierExpanded) {
        // densable zky: past sessions are kind:"earlier", not jobs
        for (const session of earlierSessions) {
          rows.push({ kind: 'earlier', session });
        }
      } else {
        rows.push({
          kind: 'fold',
          group: 'earlier',
          hidden: earlierSessions.length,
        });
      }
    }
    return rows;
  };

  // densable We ?? zky — simple oxy has no headers and no earlier kind.
  if (simpleBuilt) return simpleBuilt.rows;

  if (groupMode === 'directory' && cwdGroups) {
    return appendEarlier(buildDirectoryModeFlatRows({ groups: cwdGroups, foldedGroups }));
  }
  if (groupMode === 'group' && customGroups) {
    return buildCustomGroupModeFlatRows({
      groups: customGroups,
      foldedGroups,
      earlier: earlierSessions,
      earlierExpanded,
    });
  }
  return appendEarlier(
    buildStateModeFlatRows({
      pinned,
      review,
      blocked,
      working: active,
      done,
      foldedGroups,
      doneCap,
      doneCapExpanded,
    }),
  );
}

export function getAgentViewGroupHeaderLabel(group: string): string {
  if (group === 'earlier') return 'Earlier';
  if (group.startsWith('dir:')) return group.slice(4);
  if (group.startsWith('group:')) return group.slice(6);
  return FLEET_STATE_GROUP_LABELS[group as FleetStateGroup] ?? group;
}

/**
 * Official 2.1.345 (#320) — hint displayed when `/stop` is typed in `claude agents`
 * instead of falling through to `parseDispatch` and starting a new session.
 */
export function getAgentViewStopSlashHint(): string {
  return 'Open the session you mean and run /stop there.';
}

/** Official 2.1.345 (#219) — env var carrying /model, /effort, and /fast across AgentView update relaunch. */
export const CLAUDE_AGENTS_RELAUNCH_CHOICES_ENV = 'CLAUDE_AGENTS_RELAUNCH_CHOICES';

export type AgentViewRelaunchChoices = {
  model?: string;
  effort?: string;
  fastMode?: boolean;
};

/**
 * Official 2.1.345 (#219) — serialize AgentView `/model`, `/effort`, and `/fast`
 * new-session choices into JSON for `CLAUDE_AGENTS_RELAUNCH_CHOICES`.
 */
export function serializeAgentViewRelaunchChoices(choices: AgentViewRelaunchChoices): string | undefined {
  const payload: AgentViewRelaunchChoices = {};
  if (typeof choices.model === 'string' && choices.model.trim() !== '') {
    payload.model = choices.model.trim();
  }
  if (typeof choices.effort === 'string' && choices.effort.trim() !== '') {
    payload.effort = choices.effort.trim();
  }
  if (typeof choices.fastMode === 'boolean') {
    payload.fastMode = choices.fastMode;
  }
  return Object.keys(payload).length > 0 ? JSON.stringify(payload) : undefined;
}

/**
 * Official 2.1.345 (#219) — consume one-shot `CLAUDE_AGENTS_RELAUNCH_CHOICES`
 * (and `CLAUDE_CODE_AGENT_VIEW_RELAUNCH`) on AgentView boot so `/model`,
 * `/effort`, and `/fast` choices survive an update relaunch.
 */
export function consumeAgentViewRelaunchMarker(env: NodeJS.ProcessEnv = process.env): {
  relaunched: boolean;
  choices: AgentViewRelaunchChoices;
} {
  const rawMarker = env.CLAUDE_CODE_AGENT_VIEW_RELAUNCH;
  const rawChoices = env[CLAUDE_AGENTS_RELAUNCH_CHOICES_ENV];
  delete env.CLAUDE_CODE_AGENT_VIEW_RELAUNCH;
  delete env[CLAUDE_AGENTS_RELAUNCH_CHOICES_ENV];
  const choices: AgentViewRelaunchChoices = {};
  if (typeof rawChoices === 'string' && rawChoices.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(rawChoices);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.model === 'string' && obj.model.trim() !== '') {
          choices.model = obj.model.trim();
        }
        if (typeof obj.effort === 'string' && obj.effort.trim() !== '') {
          choices.effort = obj.effort.trim();
        }
        if (typeof obj.fastMode === 'boolean') {
          choices.fastMode = obj.fastMode;
        }
      }
    } catch {
      // ignore malformed relaunch payload
    }
  }
  const relaunched = rawMarker === '1' || rawMarker === 'true' || Object.keys(choices).length > 0;
  return { relaunched, choices };
}

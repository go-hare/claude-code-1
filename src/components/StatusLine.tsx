import { feature } from 'bun:bundle';
import * as React from 'react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { logEvent } from 'src/services/analytics/index.js';
import { useAppState, useSetAppState } from 'src/state/AppState.js';
import type { PermissionMode } from 'src/utils/permissions/PermissionMode.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import {
  getIsRemoteMode,
  getKairosActive,
  getMainThreadAgentType,
  getOriginalCwd,
  getSdkBetas,
  getSessionId,
} from '../bootstrap/state.js';
import { DEFAULT_OUTPUT_STYLE_NAME } from '../constants/outputStyles.js';
import {
  getTotalAPIDuration,
  getTotalCost,
  getTotalDuration,
  getTotalInputTokens,
  getTotalLinesAdded,
  getTotalLinesRemoved,
  getTotalOutputTokens,
} from '../cost-tracker.js';
import { useMainLoopModel } from '../hooks/useMainLoopModel.js';
import { type ReadonlySettings, useSettings } from '../hooks/useSettings.js';
import { Ansi, Box, Text } from '@anthropic/ink';
import { isAutoCompactEnabled } from '../services/compact/autoCompact.js';
import { getRawUtilization } from '../services/claudeAiLimits.js';
import type { Message } from '../types/message.js';
import type { StatusLineCommandInput } from '../types/statusLine.js';
import { resolveAutoCompactWindow, resolvePerModelSettingsAutoCompactWindow } from '../utils/autoCompactWindow.js';
import { getAPIProvider } from '../utils/model/providers.js';
import { promptCacheCommandFields } from '../commands/cost/promptCacheStatus.js';
import { statusLineRateLimits } from './statusLineRateLimits.js';
import type { VimMode } from '../types/textInputTypes.js';
import { checkHasTrustDialogAccepted } from '../utils/config.js';
import { calculateContextPercentages, getContextWindowForModel } from '../utils/context.js';
import { getCwd, subscribeCwd } from '../utils/cwd.js';
import { logForDebugging } from '../utils/debug.js';
import {
  type EffortLevel,
  type EffortValue,
  getDisplayedEffortLevel,
  modelSupportsEffort,
  pdSessionEffort,
  type SessionEffortTag,
  type SettingsEffortTable,
} from '../utils/effort.js';
import { isFullscreenEnvEnabled } from '../utils/fullscreen.js';
import { createBaseHookInput, executeStatusLineCommand } from '../utils/hooks.js';
import { getLastAssistantMessage } from '../utils/messages.js';
import { getRuntimeMainLoopModel, type ModelName, renderModelName } from '../utils/model/model.js';
import { getCurrentSessionTitle, subscribeSessionTitleChanged } from '../utils/sessionStorage.js';
import { modelRejectsDisabledThinking } from '../utils/thinking.js';
import { doesMostRecentAssistantMessageExceed200k, getCurrentUsage } from '../utils/tokens.js';
import { getCurrentWorktreeSession } from '../utils/worktree.js';
import { isVimModeEnabled } from './PromptInput/utils.js';
import { computeHitRate, tokenSignature } from '../utils/cacheStats.js';
import { onResponse as cacheOnResponse, getCacheStatsState, initCacheStatsState } from '../utils/cacheStatsState.js';
import { BuiltinStatusLine } from './BuiltinStatusLine.js';

// ---------------------------------------------------------------------------
// CachePill — cache hit-rate + 1-hour TTL countdown pill
// ---------------------------------------------------------------------------

const CACHE_TTL_MS = 60 * 60 * 1000; // 60 minutes

function padTwo(n: number): string {
  return String(Math.floor(n)).padStart(2, '0');
}

function formatCountdown(remainingMs: number): string {
  if (remainingMs <= 0) return 'exp';
  const mins = Math.floor(remainingMs / 60_000);
  const secs = Math.floor((remainingMs % 60_000) / 1000);
  return `${padTwo(mins)}:${padTwo(secs)}`;
}

type CachePillProps = {
  messages: Message[];
  lastAssistantMessageId?: string | null;
};

function CachePill({ messages, lastAssistantMessageId }: CachePillProps): React.ReactNode {
  const [now, setNow] = useState(() => Date.now());
  const [isFlashOn, setIsFlashOn] = useState(true);
  const [cacheState, setCacheState] = useState(() => getCacheStatsState());

  // Memoize message scan so 1s countdown ticks do not re-scan the full
  // messages array when no new assistant response has arrived.
  const usage = useMemo(
    () => getCurrentUsage(messages),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- messages array is read via ref in StatusLine; lastAssistantMessageId signals new assistant responses
    [messages, lastAssistantMessageId],
  );
  const usageSig = useMemo(() => (usage !== null ? tokenSignature(usage) : null), [usage]);

  // Feed new responses into the in-memory singleton in an effect (never during render).
  const prevSigRef = useRef<string | null>(null);
  useEffect(() => {
    if (usage === null || usageSig === null) return;
    if (usageSig === prevSigRef.current) return;
    prevSigRef.current = usageSig;
    setCacheState(cacheOnResponse(usage));
  }, [usage, usageSig]);

  const { lastResetAt, lastHitRate } = cacheState;

  // Derived timing
  const elapsed = lastResetAt !== null ? now - lastResetAt : null;
  const remaining = elapsed !== null ? CACHE_TTL_MS - elapsed : null;
  const elapsedMin = elapsed !== null ? elapsed / 60_000 : null;
  const isExpired = remaining !== null && remaining <= 0;

  // 1-second countdown ticker
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // 500ms flash in last 5 minutes
  const inFlashZone = elapsedMin !== null && elapsedMin >= 55 && !isExpired;
  useEffect(() => {
    if (!inFlashZone) {
      setIsFlashOn(true);
      return;
    }
    const id = setInterval(() => setIsFlashOn(v => !v), 500);
    return () => clearInterval(id);
  }, [inFlashZone]);

  // Load persisted fallback once on mount
  const initDoneRef = useRef(false);
  useEffect(() => {
    if (initDoneRef.current) return;
    initDoneRef.current = true;
    let cancelled = false;
    const sid = getSessionId();
    void initCacheStatsState(sid).then(() => {
      if (!cancelled) {
        setCacheState(getCacheStatsState());
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const displayHitRate = usage !== null ? computeHitRate(usage) : lastHitRate;

  // No data yet — show placeholder
  if (displayHitRate === null && lastResetAt === null) {
    return <Text dimColor>{' Cache --% --:--'}</Text>;
  }

  const countdownText = remaining !== null ? formatCountdown(remaining) : '--:--';
  const hitRateText = displayHitRate !== null ? `${displayHitRate}%` : '--%';

  // Timer color by elapsed bucket — using theme keys
  type TimerThemeKey = 'success' | 'warning' | 'error' | 'inactive';
  let timerColor: TimerThemeKey;
  if (isExpired || elapsedMin === null) {
    timerColor = 'inactive';
  } else if (elapsedMin < 20) {
    timerColor = 'success';
  } else if (elapsedMin < 40) {
    timerColor = 'warning';
  } else {
    timerColor = 'error';
  }

  // Hit-rate color — using theme keys
  const hitRateColor: 'success' | 'inactive' = displayHitRate !== null && displayHitRate >= 50 ? 'success' : 'inactive';

  return (
    <Text>
      <Text dimColor>{' Cache '}</Text>
      <Text color={hitRateColor}>{hitRateText}</Text>
      <Text color={timerColor} dimColor={inFlashZone && !isFlashOn}>
        {' '}
        {countdownText}
      </Text>
    </Text>
  );
}

export function statusLineShouldDisplay(settings: ReadonlySettings): boolean {
  // Assistant mode: statusline fields (model, permission mode, cwd) reflect the
  // REPL/daemon process, not what the agent child is actually running. Hide it.
  if (feature('KAIROS') && getKairosActive()) return false;
  // Show the status line when explicitly enabled, or when a statusLine command
  // is configured (backward compatibility for users who set statusLine.command
  // without toggling statusLineEnabled). Only hide when explicitly disabled.
  if (settings?.statusLineEnabled === false) return false;
  return settings?.statusLineEnabled === true || !!settings?.statusLine?.command;
}

export type StatusLinePrStatus = {
  number: number;
  url: string;
  reviewState?: string | null;
  kind?: string;
};

/**
 * Official 2.1.337 (#177) `aoi(e, o, s = o)` (`chunk-872997pb.js`):
 * Compute status-line `used_percentage` and `remaining_percentage` against the
 * auto-compact window (`effectiveWindow`) when auto-compact is enabled, while
 * keeping `context_window_size` as the model's full window so scripts reading
 * `total_input_tokens / context_window_size` still see the full window.
 */
export function buildStatusLineContextWindow(
  currentUsage: ReturnType<typeof getCurrentUsage>,
  contextWindowSize: number,
  effectiveWindow = contextWindowSize,
): StatusLineCommandInput['context_window'] {
  const percentages = calculateContextPercentages(currentUsage, effectiveWindow);
  return {
    total_input_tokens: getTotalInputTokens(),
    total_output_tokens: getTotalOutputTokens(),
    context_window_size: contextWindowSize,
    current_usage: currentUsage,
    used_percentage: percentages.used,
    remaining_percentage: percentages.remaining,
  };
}

export function buildStatusLineCommandInput(
  permissionMode: PermissionMode,
  exceeds200kTokens: boolean,
  settings: ReadonlySettings,
  messages: Message[],
  addedDirs: string[],
  mainLoopModel: ModelName,
  vimMode?: VimMode,
  fastMode?: boolean,
  effortValue?: EffortValue,
  thinkingEnabled?: boolean,
  prStatus?: StatusLinePrStatus | null,
  sessionEffort?: SessionEffortTag,
  settingsEffortTable?: SettingsEffortTable,
): StatusLineCommandInput & {
  fast_mode: boolean;
  effort?: { level: EffortValue };
  thinking: { enabled: boolean };
  pr?: {
    number: number;
    url: string;
    review_state?: string;
    kind?: string;
  };
} {
  const agentType = getMainThreadAgentType();
  const worktreeSession = getCurrentWorktreeSession();
  const runtimeModel = getRuntimeMainLoopModel({
    permissionMode,
    mainLoopModel,
    exceeds200kTokens,
  });
  const outputStyleName = settings?.outputStyle || DEFAULT_OUTPUT_STYLE_NAME;

  const currentUsage = getCurrentUsage(messages);
  const contextWindowSize = getContextWindowForModel(runtimeModel, getSdkBetas());
  const effectiveWindow = isAutoCompactEnabled()
    ? resolveAutoCompactWindow(runtimeModel, resolvePerModelSettingsAutoCompactWindow(runtimeModel, settings)).window
    : contextWindowSize;
  const contextWindow = buildStatusLineContextWindow(currentUsage, contextWindowSize, effectiveWindow);

  const sessionId = getSessionId();
  const sessionName = getCurrentSessionTitle(sessionId);
  const rawUtil = getRawUtilization();
  const rateLimits = statusLineRateLimits(rawUtil, getAPIProvider());
  const supportsEffort = modelSupportsEffort(runtimeModel);
  const pdEffort = pdSessionEffort({ sessionEffort, effortValue, settingsEffortTable }, runtimeModel);
  const level = getDisplayedEffortLevel(runtimeModel, pdEffort);
  const enabled = thinkingEnabled !== false || modelRejectsDisabledThinking(runtimeModel);
  const number = prStatus?.number ?? 0;
  const url = prStatus?.url ?? '';
  const review_state = prStatus?.reviewState ?? undefined;
  const kind = prStatus?.kind;
  return {
    ...createBaseHookInput(),
    ...(sessionName && { session_name: sessionName }),
    model: {
      id: runtimeModel,
      display_name: renderModelName(runtimeModel),
    },
    workspace: {
      current_dir: getCwd(),
      project_dir: getOriginalCwd(),
      added_dirs: addedDirs,
    },
    version: MACRO.VERSION,
    output_style: {
      name: outputStyleName,
    },
    cost: {
      total_cost_usd: getTotalCost(),
      total_duration_ms: getTotalDuration(),
      total_api_duration_ms: getTotalAPIDuration(),
      total_lines_added: getTotalLinesAdded(),
      total_lines_removed: getTotalLinesRemoved(),
    },
    context_window: contextWindow,
    exceeds_200k_tokens: exceeds200kTokens,
    ...promptCacheCommandFields(),
    fast_mode: Boolean(fastMode),
    ...(supportsEffort && { effort: { level } }),
    thinking: { enabled },
    ...(rateLimits && {
      rate_limits: rateLimits,
    }),
    ...(isVimModeEnabled() && {
      vim: {
        mode: vimMode ?? 'INSERT',
      },
    }),
    ...(agentType && {
      agent: {
        name: agentType,
      },
    }),
    ...(getIsRemoteMode() && {
      remote: {
        session_id: getSessionId(),
      },
    }),
    ...(prStatus && {
      pr: {
        number,
        url,
        ...(review_state && { review_state }),
        ...(kind && { kind }),
      },
    }),
    ...(worktreeSession && {
      worktree: {
        name: worktreeSession.worktreeName,
        path: worktreeSession.worktreePath,
        branch: worktreeSession.worktreeBranch,
        original_cwd: worktreeSession.originalCwd,
        original_branch: worktreeSession.originalBranch,
      },
    }),
  };
}

type Props = {
  // messages stays behind a ref (read only in the debounced callback);
  // lastAssistantMessageId is the actual re-render trigger.
  messagesRef: React.RefObject<Message[]>;
  lastAssistantMessageId: string | null;
  vimMode?: VimMode;
};

export function getLastAssistantMessageId(messages: Message[]): string | null {
  return getLastAssistantMessage(messages)?.uuid ?? null;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

export function resolveStatusLineRefreshIntervalMs(refreshInterval: number | undefined): number | null {
  return refreshInterval === undefined ? null : Math.max(1, refreshInterval) * 1000;
}

// Official 2.1.334 (#493) `gTo`: include `:` in SGR params so colon-form
// 256-color / truecolor sequences (`38:5:...`, `38:2::...`) carry onto later
// lines of a multi-line status line.
const STATUSLINE_ANSI_CARRY_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: carry SGR and OSC-8 sequences across statusline lines
  /\x1b\[[\d;:]*m|\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g;

const STATUSLINE_BIDI_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function sanitizeStatusLineText(text: string): string {
  return text.replaceAll('\t', '    ').replace(STATUSLINE_BIDI_RE, '');
}

export function splitStatusLineOutput(text: string): string[] {
  const sanitized = sanitizeStatusLineText(text);
  const lines = sanitized.split('\n');
  if (lines.length === 1) return lines;
  const result = [lines[0]!];
  let carriedAnsi = '';
  for (let i = 1; i < lines.length; i++) {
    carriedAnsi += (lines[i - 1]!.match(STATUSLINE_ANSI_CARRY_RE) ?? []).join('');
    result.push(carriedAnsi + lines[i]!);
  }
  return result;
}

function StatusLineOutput({ text }: { text: string }): React.ReactNode {
  const lines = splitStatusLineOutput(text);
  if (lines.length === 1) {
    return (
      <Text dimColor wrap="truncate">
        <Ansi>{lines[0]!}</Ansi>
      </Text>
    );
  }
  return (
    <Box flexDirection="column">
      {lines.map((line, index) => (
        <Text key={index} dimColor wrap="truncate">
          <Ansi>{line}</Ansi>
        </Text>
      ))}
    </Box>
  );
}

function StatusLineInner({ messagesRef, lastAssistantMessageId, vimMode }: Props): React.ReactNode {
  const abortControllerRef = useRef<AbortController | undefined>(undefined);
  const permissionMode = useAppState(s => s.toolPermissionContext.mode);
  const additionalWorkingDirectories = useAppState(s => s.toolPermissionContext.additionalWorkingDirectories);
  const statusLineText = useAppState(s => s.statusLineText);
  const fastMode = useAppState(s => Boolean(s.fastMode));
  const sessionEffort = useAppState(s => s.sessionEffort);
  const settingsEffortTable = useAppState(s => s.settingsEffortTable);
  const thinkingEnabled = useAppState(s => s.thinkingEnabled);
  const prStatus = useAppState(s => (s as { prStatus?: StatusLinePrStatus | null }).prStatus ?? null);
  // Official 2.1.326 #200: refresh status line on terminal resize, /cd, and /rename.
  const { columns } = useTerminalSize();
  const currentCwd = useSyncExternalStore(subscribeCwd, getCwd, getCwd);
  const sessionTitle = useSyncExternalStore(
    subscribeSessionTitleChanged,
    () => getCurrentSessionTitle(getSessionId()),
    () => undefined,
  );
  const setAppState = useSetAppState();
  const settings = useSettings();
  // AppState-sourced model — same source as API requests. getMainLoopModel()
  // re-reads settings.json on every call, so another session's /model write
  // would leak into this session's statusline (anthropics/claude-code#37596).
  const mainLoopModel = useMainLoopModel();

  // Keep latest values in refs for stable callback access
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const vimModeRef = useRef(vimMode);
  vimModeRef.current = vimMode;
  const permissionModeRef = useRef(permissionMode);
  permissionModeRef.current = permissionMode;
  const addedDirsRef = useRef(additionalWorkingDirectories);
  addedDirsRef.current = additionalWorkingDirectories;
  const mainLoopModelRef = useRef(mainLoopModel);
  mainLoopModelRef.current = mainLoopModel;
  const fastModeRef = useRef(fastMode);
  fastModeRef.current = fastMode;
  const sessionEffortRef = useRef(sessionEffort);
  sessionEffortRef.current = sessionEffort;
  const settingsEffortTableRef = useRef(settingsEffortTable);
  settingsEffortTableRef.current = settingsEffortTable;
  const thinkingEnabledRef = useRef(thinkingEnabled);
  thinkingEnabledRef.current = thinkingEnabled;
  const prStatusRef = useRef(prStatus);
  prStatusRef.current = prStatus;

  // Track previous state to detect changes and cache expensive calculations
  const previousStateRef = useRef<{
    messageId: string | null;
    exceeds200kTokens: boolean;
    permissionMode: PermissionMode;
    vimMode: VimMode | undefined;
    mainLoopModel: ModelName;
    fastMode: boolean;
    sessionEffort: SessionEffortTag | undefined;
    settingsEffortTable: SettingsEffortTable | undefined;
    thinkingEnabled: boolean | undefined;
    prStatus: StatusLinePrStatus | null;
    columns: number;
    cwd: string;
    sessionTitle: string | undefined;
  }>({
    messageId: null,
    exceeds200kTokens: false,
    permissionMode,
    vimMode,
    mainLoopModel,
    fastMode,
    sessionEffort,
    settingsEffortTable,
    thinkingEnabled,
    prStatus,
    columns,
    cwd: currentCwd,
    sessionTitle,
  });

  // Debounce timer ref
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // True when the next invocation should log its result (first run or after settings reload)
  const logNextResultRef = useRef(true);

  // Stable update function — reads latest values from refs
  const doUpdate = useCallback(async () => {
    // Cancel any in-flight requests
    abortControllerRef.current?.abort();

    const controller = new AbortController();
    abortControllerRef.current = controller;

    const msgs = messagesRef.current;

    const logResult = logNextResultRef.current;
    logNextResultRef.current = false;

    // Recalculate exceeds200kTokens whenever messages changed — even when no
    // custom shell statusLine.command is configured — so previousStateRef and
    // built-in status metrics stay accurate past 200k tokens.
    let exceeds200kTokens = previousStateRef.current.exceeds200kTokens;
    const currentMessageId = getLastAssistantMessageId(msgs);
    if (currentMessageId !== previousStateRef.current.messageId) {
      exceeds200kTokens = doesMostRecentAssistantMessageExceed200k(msgs);
      previousStateRef.current.messageId = currentMessageId;
      previousStateRef.current.exceeds200kTokens = exceeds200kTokens;
    }

    // Skip the shell command path entirely when no command is configured.
    // The top row (BuiltinStatusLine + CachePill) renders unconditionally, so
    // there's nothing to execute here when settings.statusLine is missing.
    if (!settingsRef.current?.statusLine?.command) {
      return;
    }

    try {
      const statusInput = buildStatusLineCommandInput(
        permissionModeRef.current,
        exceeds200kTokens,
        settingsRef.current,
        msgs,
        Array.from(addedDirsRef.current.keys()),
        mainLoopModelRef.current,
        vimModeRef.current,
        fastModeRef.current,
        undefined,
        thinkingEnabledRef.current,
        prStatusRef.current,
        sessionEffortRef.current,
        settingsEffortTableRef.current,
      );

      const text = await executeStatusLineCommand(statusInput, controller.signal, undefined, logResult);
      if (!controller.signal.aborted) {
        setAppState(prev => {
          if (prev.statusLineText === text) return prev;
          return { ...prev, statusLineText: text };
        });
      }
    } catch {
      // Silently ignore errors in status line updates
    }
  }, [messagesRef, setAppState]);

  // Stable debounced schedule function — no deps, uses refs
  const scheduleUpdate = useCallback(() => {
    if (debounceTimerRef.current !== undefined) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(
      (ref, doUpdate) => {
        ref.current = undefined;
        void doUpdate();
      },
      300,
      debounceTimerRef,
      doUpdate,
    );
  }, [doUpdate]);

  // densable 2.1.216: skip first effect fire so mount's doUpdate() is the only
  // initial statusline run (avoids double shell on resume/mount).
  const skipFirstStatusDepsEffect = useRef(true);
  // Only trigger update when assistant message, permission mode, vim mode, or model actually changes
  useEffect(() => {
    if (skipFirstStatusDepsEffect.current) {
      skipFirstStatusDepsEffect.current = false;
      return;
    }
    if (
      lastAssistantMessageId !== previousStateRef.current.messageId ||
      permissionMode !== previousStateRef.current.permissionMode ||
      vimMode !== previousStateRef.current.vimMode ||
      mainLoopModel !== previousStateRef.current.mainLoopModel ||
      fastMode !== previousStateRef.current.fastMode ||
      sessionEffort !== previousStateRef.current.sessionEffort ||
      settingsEffortTable !== previousStateRef.current.settingsEffortTable ||
      thinkingEnabled !== previousStateRef.current.thinkingEnabled ||
      prStatus !== previousStateRef.current.prStatus ||
      columns !== previousStateRef.current.columns ||
      currentCwd !== previousStateRef.current.cwd ||
      sessionTitle !== previousStateRef.current.sessionTitle
    ) {
      // Don't update messageId here — let doUpdate handle it so
      // exceeds200kTokens is recalculated with the latest messages
      previousStateRef.current.permissionMode = permissionMode;
      previousStateRef.current.vimMode = vimMode;
      previousStateRef.current.mainLoopModel = mainLoopModel;
      previousStateRef.current.fastMode = fastMode;
      previousStateRef.current.sessionEffort = sessionEffort;
      previousStateRef.current.settingsEffortTable = settingsEffortTable;
      previousStateRef.current.thinkingEnabled = thinkingEnabled;
      previousStateRef.current.prStatus = prStatus;
      previousStateRef.current.columns = columns;
      previousStateRef.current.cwd = currentCwd;
      previousStateRef.current.sessionTitle = sessionTitle;
      scheduleUpdate();
    }
  }, [
    lastAssistantMessageId,
    permissionMode,
    vimMode,
    mainLoopModel,
    fastMode,
    sessionEffort,
    settingsEffortTable,
    thinkingEnabled,
    prStatus,
    columns,
    currentCwd,
    sessionTitle,
    scheduleUpdate,
  ]);

  // When the statusLine command changes (hot reload), log the next result
  const statusLineCommand = settings?.statusLine?.command;
  const isFirstSettingsRender = useRef(true);
  useEffect(() => {
    if (isFirstSettingsRender.current) {
      isFirstSettingsRender.current = false;
      return;
    }
    logNextResultRef.current = true;
    void doUpdate();
  }, [statusLineCommand, doUpdate]);

  // Periodic refresh when statusLine.refreshInterval is configured
  const refreshInterval = settings?.statusLine?.refreshInterval;
  useEffect(() => {
    const intervalMs = resolveStatusLineRefreshIntervalMs(refreshInterval);
    if (intervalMs === null) return;
    const delay = Math.min(MAX_TIMEOUT_MS, intervalMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      scheduleUpdate();
      timer = setTimeout(tick, delay);
    };
    timer = setTimeout(tick, delay);
    return () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    };
  }, [refreshInterval, scheduleUpdate]);

  // Separate effect for logging on mount
  useEffect(() => {
    const statusLine = settings?.statusLine;
    if (statusLine) {
      logEvent('tengu_status_line_mount', {
        command_length: statusLine.command.length,
        padding: statusLine.padding,
      });
      // Log if status line is configured but disabled by disableAllHooks
      if (settings.disableAllHooks === true) {
        logForDebugging('Status line is configured but disableAllHooks is true', { level: 'warn' });
      }
      if (!checkHasTrustDialogAccepted()) {
        logForDebugging('Status line command skipped: workspace trust not accepted', { level: 'warn' });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // Only run once on mount - settings stable for initial logging

  // Initial update on mount + cleanup on unmount
  useEffect(() => {
    void doUpdate();

    return () => {
      abortControllerRef.current?.abort();
      if (debounceTimerRef.current !== undefined) {
        clearTimeout(debounceTimerRef.current);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // Only run once on mount, not when doUpdate changes

  // Get padding from settings or default to 0
  const paddingX = settings?.statusLine?.padding ?? 0;

  // ---- Top row data: feed BuiltinStatusLine (model + ctx + 5h + 7d + cost) ---
  // Compute exceeds200kTokens reactively on lastAssistantMessageId even when no
  // custom statusLine.command is configured so context window sizing past 200k
  // tokens is always accurate for BuiltinStatusLine.
  const builtinExceeds200kTokens = useMemo(
    () => doesMostRecentAssistantMessageExceed200k(messagesRef.current),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- messagesRef is stable; lastAssistantMessageId triggers recompute
    [lastAssistantMessageId, messagesRef],
  );
  const builtinRuntimeModel = getRuntimeMainLoopModel({
    permissionMode,
    mainLoopModel,
    exceeds200kTokens: builtinExceeds200kTokens,
  });
  const builtinContextWindowSize = getContextWindowForModel(builtinRuntimeModel, getSdkBetas());
  const builtinCurrentUsage = useMemo(
    () => getCurrentUsage(messagesRef.current),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- messagesRef is stable; lastAssistantMessageId triggers recompute
    [lastAssistantMessageId, messagesRef],
  );
  const builtinUsedTokens = builtinCurrentUsage
    ? builtinCurrentUsage.input_tokens +
      builtinCurrentUsage.cache_creation_input_tokens +
      builtinCurrentUsage.cache_read_input_tokens
    : 0;
  const builtinContextPct = builtinCurrentUsage
    ? Math.round(calculateContextPercentages(builtinCurrentUsage, builtinContextWindowSize).used ?? 0)
    : 0;
  const builtinRawUtil = getRawUtilization();
  const fiveHourUtil = builtinRawUtil.five_hour?.utilization;
  const fiveHourResetsAt = builtinRawUtil.five_hour?.resets_at;
  const sevenDayUtil = builtinRawUtil.seven_day?.utilization;
  const sevenDayResetsAt = builtinRawUtil.seven_day?.resets_at;
  const builtinRateLimits = useMemo(
    () => ({
      ...(fiveHourUtil !== undefined &&
        fiveHourResetsAt !== undefined && {
          five_hour: {
            utilization: fiveHourUtil,
            resets_at: fiveHourResetsAt,
          },
        }),
      ...(sevenDayUtil !== undefined &&
        sevenDayResetsAt !== undefined && {
          seven_day: {
            utilization: sevenDayUtil,
            resets_at: sevenDayResetsAt,
          },
        }),
    }),
    [fiveHourUtil, fiveHourResetsAt, sevenDayUtil, sevenDayResetsAt],
  );

  // BuiltinStatusLine + CachePill: only when statusLineEnabled is explicitly true.
  // Shell command output: only when a statusLine.command is configured.
  // These are independent — a user can have one, both, or neither.
  const showBuiltin = settings?.statusLineEnabled === true;
  const hasShellCommand = !!settings?.statusLine?.command;

  return (
    <Box flexDirection="column" paddingX={paddingX}>
      {/* Top: built-in fork status (model | ctx | 5h | 7d | cost) + Cache pill */}
      {showBuiltin && (
        <Box gap={2}>
          <BuiltinStatusLine
            modelName={renderModelName(builtinRuntimeModel)}
            contextUsedPct={builtinContextPct}
            usedTokens={builtinUsedTokens}
            contextWindowSize={builtinContextWindowSize}
            totalCostUsd={getTotalCost()}
            rateLimits={builtinRateLimits}
          />
          <CachePill messages={messagesRef.current} lastAssistantMessageId={lastAssistantMessageId} />
        </Box>
      )}
      {/* Bottom: user-configured /statusline shell stdout (reserves row in fullscreen) */}
      {statusLineText ? (
        <StatusLineOutput text={statusLineText} />
      ) : hasShellCommand && isFullscreenEnvEnabled() ? (
        <Text> </Text>
      ) : null}
    </Box>
  );
}

// Parent (PromptInputFooter) re-renders on every setMessages, but StatusLine's
// own props now only change when lastAssistantMessageId flips — memo keeps it
// from being dragged along (previously ~18 no-prop-change renders per session).
export const StatusLine = memo(StatusLineInner);

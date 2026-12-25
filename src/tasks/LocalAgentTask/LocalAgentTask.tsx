import { randomUUID } from 'crypto';
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs';
import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs';
import { getIsNonInteractiveSession, getSdkAgentProgressSummariesEnabled } from '../../bootstrap/state.js';
import { shouldSubagentWaitForOwnSubagents } from '../../utils/forkSubagentGate.js';
import { advanceSharedPrintBgWaitFirstIdle } from '../../utils/printBgWaitCore.js';
import {
  OUTPUT_FILE_TAG,
  STATUS_TAG,
  SUMMARY_TAG,
  TASK_ID_TAG,
  TASK_NOTIFICATION_TAG,
  TOOL_USE_ID_TAG,
  WORKTREE_BRANCH_TAG,
  WORKTREE_PATH_TAG,
  WORKTREE_TAG,
} from '../../constants/xml.js';
import { abortSpeculation } from '../../services/PromptSuggestion/speculation.js';
import type { AppState } from '../../state/AppState.js';
import type { SetAppState, Task, TaskStateBase } from '../../Task.js';
import { createTaskStateBase, isTerminalTaskStatus } from '../../Task.js';
import type { Tools } from '../../Tool.js';
import { findToolByName } from '../../Tool.js';
import type { AgentToolResult } from 'src/tools/AgentTool/agentToolUtils.js';
import { SEND_MESSAGE_TOOL_NAME } from 'src/tools/SendMessageTool/constants.js';
import { SUBAGENT_HANDBACK_TOOL_NAME } from 'src/tools/SubagentHandbackTool/constants.js';
import { type AgentDefinition, isBuiltInAgent } from 'src/tools/AgentTool/loadAgentsDir.js';
import { SYNTHETIC_OUTPUT_TOOL_NAME } from 'src/tools/SyntheticOutputTool/SyntheticOutputTool.js';
import { asAgentId } from '../../types/ids.js';
import type { AgentId } from '../../types/ids.js';
import type { Message } from '../../types/message.js';
import { createAbortController, createChildAbortController } from '../../utils/abortController.js';
import type { EffortValue } from '../../utils/effort.js';
import {
  noteWorkerCheckin,
  type SpawnedSubagentHandle,
  type WebFetchSavedFiles,
} from '../../utils/subagentSpawnLedger.js';
import { resetImageRereadState } from '../../utils/subagentCacheEvict.js';
import type { ActiveTaskExecutionContext } from '../../utils/tasks.js';
import { registerCleanup } from '../../utils/cleanupRegistry.js';
import { getToolSearchOrReadInfo } from '../../utils/collapseReadSearch.js';
import { isDisklessActive } from '../../utils/disklessGuards.js';
import { dequeueAllMatching, enqueuePendingNotification, getCommandQueue } from '../../utils/messageQueueManager.js';
import { logForDebugging } from '../../utils/debug.js';
import { createSleepAwareElapsedTracker, monotonicNowMs } from '../../utils/sleep.js';
import { logError } from '../../utils/log.js';
import { exclusiveCallQueuedBehind } from '../../services/tools/StreamingToolExecutor.js';
import {
  getAgentTranscriptPath,
  isTranscriptPersistenceDisabled,
  readAgentMetadata,
  writeAgentMetadata,
} from '../../utils/sessionStorage.js';
import { stopObserverPairing } from '../../utils/observerAgents.js';
import { getTaskExecutionMetadata, getTaskListId, listTasks, markTaskCompletionSuggested } from '../../utils/tasks.js';
import {
  evictTaskOutput,
  getTaskOutputPath,
  initTaskOutput,
  initTaskOutputAsSymlink,
} from '../../utils/task/diskOutput.js';
import {
  addKeepaliveReason,
  agentKeepaliveReason,
  computePanelEvictAfter,
  hasLiveAgentKeepaliveChildren,
  idleWindowKeepaliveReason,
  IDLE_WINDOW_KEEPALIVE_REASON,
  IDLE_WINDOW_MS,
  isParkedKeepaliveAgent,
  registerTask,
  removeKeepaliveReason,
  sweepStaleKeepaliveReasons,
  updateTaskState,
} from '../../utils/task/framework.js';
import {
  createTaskRegistry,
  EMPTY_TASK_TRANSCRIPT,
  type TaskRegistry,
  updateTaskTranscriptMessage,
} from '../../utils/taskRegistry.js';
import { emitTaskProgress } from '../../utils/task/sdkProgress.js';
import {
  getBootstrapSession,
  getBootstrapSessionHost,
  HostSlot,
  RootSessionSlot,
  runWithSession,
} from '../../utils/sessionHost.js';
import { createSignal, type Signal } from '../../utils/signal.js';
import { roughTokenCountEstimationForMessages } from '../../services/tokenEstimation.js';
import { validateWorkerResult } from '../../coordinator/workerResultValidator.js';
import { escapeXml } from '../../utils/xml.js';
import type { TaskState } from '../types.js';

/**
 * densable Xm(get, set). Synthesize a read-only peek via setAppState identity
 * return when callers omit getAppState so cleanup / autoBackground / keepalive
 * gates never silently no-op.
 */
function xm(setAppState: SetAppState, getAppState: (() => AppState) | undefined): TaskRegistry {
  const readState: () => AppState =
    getAppState ??
    (() => {
      let snapshot = { tasks: {} } as unknown as AppState;
      setAppState(prev => {
        snapshot = prev;
        return prev;
      });
      return snapshot;
    });
  return createTaskRegistry(readState, setAppState);
}

/**
 * densable Weo (`vs()` signal): fire agentId when DSu completes with
 * non-empty pendingMessages so REPL luf-hook can Qeo→Aye resume.
 * Scoped per root session via RootSessionSlot.
 */
const strandedAgentResumeBySession = new RootSessionSlot<Signal<[agentId: string]>>(() =>
  createSignal<[agentId: string]>(),
);

export const strandedAgentResume: Signal<[agentId: string]> = {
  subscribe(listener) {
    return strandedAgentResumeBySession.of(getBootstrapSession()).subscribe(listener);
  },
  emit(agentId) {
    strandedAgentResumeBySession.peek(getBootstrapSession())?.emit(agentId);
  },
  clear() {
    strandedAgentResumeBySession.peek(getBootstrapSession())?.clear();
  },
};

/**
 * densable sqe pending entry: `{text, origin, isMeta}`.
 * `origin` mirrors densable promptOrigin (`kind: human|observer-activity|…`).
 */
export type PendingAgentMessageOrigin = {
  kind: string;
  [key: string]: unknown;
};

/**
 * Official 2.1.326 #117: pending agent message payload accepts plain text or
 * multimodal ContentBlockParam[] (e.g. pasted images alongside text).
 */
export type PendingAgentMessageContent = string | ContentBlockParam[];

export type PendingAgentMessage = {
  text: PendingAgentMessageContent;
  origin?: PendingAgentMessageOrigin;
  isMeta: boolean;
  /** densable `shownAs` — bdt send-now uuid. */
  shownAs?: string;
};

export type QueuePendingMessageOpts = {
  origin?: PendingAgentMessageOrigin;
  isMeta?: boolean;
  shownAs?: string;
};

export type ToolActivity = {
  toolName: string;
  input: Record<string, unknown>;
  /** Pre-computed activity description from the tool, e.g. "Reading src/foo.ts" */
  activityDescription?: string;
  /** Pre-computed: true if this is a search operation (Grep, Glob, etc.) */
  isSearch?: boolean;
  /** Pre-computed: true if this is a read operation (Read, cat, etc.) */
  isRead?: boolean;
};

export type AgentProgress = {
  toolUseCount: number;
  tokenCount: number;
  lastActivity?: ToolActivity;
  recentActivities?: ToolActivity[];
  summary?: string;
};

const MAX_RECENT_ACTIVITIES = 5;

export type ProgressTracker = {
  toolUseCount: number;
  // Track input and output separately to avoid double-counting.
  // input_tokens in Claude API is cumulative per turn (includes all previous context),
  // so we keep the latest value. output_tokens is per-turn, so we sum those.
  latestInputTokens: number;
  cumulativeOutputTokens: number;
  /** Official oAr/OSo/iAr live streamed thinking/text token estimate. */
  streamedTokenEstimate: number;
  streamedTokenEstimateAtResponseStart: number;
  lastStampedResponseId: string | undefined;
  recentActivities: ToolActivity[];
  seenToolUseIds: Set<string>;
  /**
   * Incremental content-token estimate cache. getProgressUpdate used to re-scan
   * the entire message list on every progress tick (O(n) per call → O(n²) over
   * a long agent turn). We cache per-message estimates by identity + content
   * length so unchanged prefix messages are O(1) and only the growing tail is
   * re-estimated.
   */
  contentEstimateCache?: WeakMap<object, { contentLen: number; tokens: number }>;
};

export function createProgressTracker(): ProgressTracker {
  return {
    toolUseCount: 0,
    latestInputTokens: 0,
    cumulativeOutputTokens: 0,
    streamedTokenEstimate: 0,
    streamedTokenEstimateAtResponseStart: 0,
    lastStampedResponseId: undefined,
    recentActivities: [],
    seenToolUseIds: new Set(),
  };
}

export function getTokenCountFromTracker(tracker: ProgressTracker): number {
  return tracker.latestInputTokens + tracker.cumulativeOutputTokens + tracker.streamedTokenEstimate;
}

export type StreamTokenEstimateEvent = { type: 'response_start' } | { type: 'tokens'; estimatedTokensDelta: number };

/** Official iAr — update live streamed thinking/output token estimate. */
export function updateProgressFromStreamTokenEstimate(tracker: ProgressTracker, event: StreamTokenEstimateEvent): void {
  switch (event.type) {
    case 'response_start':
      tracker.streamedTokenEstimateAtResponseStart = tracker.streamedTokenEstimate;
      return;
    case 'tokens':
      tracker.streamedTokenEstimate += event.estimatedTokensDelta;
      return;
  }
}

/**
 * Resolver function that returns a human-readable activity description
 * for a given tool name and input. Used to pre-compute descriptions
 * from Tool.getActivityDescription() at recording time.
 */
export type ActivityDescriptionResolver = (toolName: string, input: Record<string, unknown>) => string | undefined;

export function updateProgressFromMessage(
  tracker: ProgressTracker,
  message: Message,
  resolveActivityDescription?: ActivityDescriptionResolver,
  tools?: Tools,
): void {
  if (message.type !== 'assistant') {
    return;
  }

  // Tool activity is independent of usage — providers may omit usage on
  // intermediate assistant turns while still emitting tool_use blocks.
  for (const content of (message.message!.content ?? []) as Array<{
    type: string;
    id?: string;
    name?: string;
    input?: unknown;
  }>) {
    if (content.type === 'tool_use') {
      // Official 2.1.326 #115: Exclude SubagentHandback (the final report call)
      // from subagent tool counts.
      if (content.name !== SUBAGENT_HANDBACK_TOOL_NAME) {
        tracker.toolUseCount++;
      }
      // Omit StructuredOutput and SubagentHandback from preview - internal tools
      if (content.name !== SYNTHETIC_OUTPUT_TOOL_NAME && content.name !== SUBAGENT_HANDBACK_TOOL_NAME) {
        if (typeof content.id === 'string') {
          if (tracker.seenToolUseIds.has(content.id)) continue;
          tracker.seenToolUseIds.add(content.id);
        }
        const input = content.input as Record<string, unknown>;
        const classification = tools ? getToolSearchOrReadInfo(content.name!, input, tools) : undefined;
        tracker.recentActivities.push({
          toolName: content.name!,
          input,
          activityDescription: resolveActivityDescription?.(content.name!, input),
          isSearch: classification?.isSearch,
          isRead: classification?.isRead,
        });
      }
    }
  }
  while (tracker.recentActivities.length > MAX_RECENT_ACTIVITIES) {
    tracker.recentActivities.shift();
  }

  const usage = message.message?.usage as BetaUsage | undefined;
  if (!usage) {
    return;
  }
  // Keep latest input (it's cumulative in the API), sum outputs.
  // Intermediate / tool-only assistant turns often report usage all-zeros
  // (streaming placeholders or providers that omit usage on tool rounds).
  // Never regress the high-water mark — that made the footer show
  // "↓ 0 tokens" after real usage had already been counted.
  //
  // Also: first-party streaming yields at content_block_stop with message_start
  // usage (often zeros for output), then mutates message.usage in place when
  // message_delta arrives. Callers must rebuild from messages after that
  // mutation (see rebuildProgressFromMessages) to pick up final counts.
  const inputTotal =
    (usage.input_tokens as number) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  if (inputTotal > 0) {
    tracker.latestInputTokens = inputTotal;
  }
  const outputTokens = usage.output_tokens as number;
  if (typeof outputTokens === 'number' && outputTokens > 0) {
    tracker.cumulativeOutputTokens += outputTokens;
  }
  const msgId = (message.message as { id?: string } | undefined)?.id;
  if (msgId !== undefined && msgId !== tracker.lastStampedResponseId) {
    tracker.lastStampedResponseId = msgId;
    tracker.streamedTokenEstimate -= tracker.streamedTokenEstimateAtResponseStart;
    tracker.streamedTokenEstimateAtResponseStart = 0;
  }
}

/**
 * Reset and recompute tracker state from a message list.
 *
 * Required because streaming providers often yield AssistantMessage before
 * final usage is known, then mutate `message.message.usage` in place when
 * message_delta arrives. Incremental updateProgressFromMessage at yield time
 * would permanently stick at 0 tokens.
 *
 * Usage is counted once per API response id (message.message.id). Parallel
 * tool-call streaming splits one response into multiple AssistantMessage
 * records that share the same id. First-party streaming also yields a separate
 * usage snapshot per content_block_stop and only writes final message_delta
 * usage onto the last sibling — so for a given id we must take the last usage
 * (last-wins), not the first. Summing every sibling would multi-count
 * output_tokens when they share one final usage object.
 */
export function rebuildProgressFromMessages(
  tracker: ProgressTracker,
  messages: readonly Message[],
  resolveActivityDescription?: ActivityDescriptionResolver,
  tools?: Tools,
): void {
  tracker.toolUseCount = 0;
  tracker.latestInputTokens = 0;
  tracker.cumulativeOutputTokens = 0;
  tracker.recentActivities = [];

  // Best usage per response id. Prefer the sibling whose usage scores highest:
  // message_delta usually lands on the last sibling, but some providers /
  // partial snapshots leave zeros on the last while an earlier sibling already
  // has real input counts. Max-score avoids "only first / stuck" footer tokens.
  const usageByResponseId = new Map<string, BetaUsage>();
  const anonymousUsages: BetaUsage[] = [];

  const scoreUsage = (usage: BetaUsage): number => {
    const inputTotal =
      (usage.input_tokens as number) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
    const outputTokens = typeof usage.output_tokens === 'number' ? (usage.output_tokens as number) : 0;
    return Math.max(0, inputTotal) + Math.max(0, outputTokens);
  };

  for (const message of messages) {
    if (message.type !== 'assistant') {
      continue;
    }

    // Always collect tool activity from every split record.
    for (const content of (message.message?.content ?? []) as Array<{
      type: string;
      name?: string;
      input?: unknown;
    }>) {
      if (content.type === 'tool_use') {
        tracker.toolUseCount++;
        if (content.name !== SYNTHETIC_OUTPUT_TOOL_NAME) {
          const input = content.input as Record<string, unknown>;
          const classification = tools ? getToolSearchOrReadInfo(content.name!, input, tools) : undefined;
          tracker.recentActivities.push({
            toolName: content.name!,
            input,
            activityDescription: resolveActivityDescription?.(content.name!, input),
            isSearch: classification?.isSearch,
            isRead: classification?.isRead,
          });
        }
      }
    }
    while (tracker.recentActivities.length > MAX_RECENT_ACTIVITIES) {
      tracker.recentActivities.shift();
    }

    const usage = message.message?.usage as BetaUsage | undefined;
    if (!usage) {
      continue;
    }

    const responseId =
      message.message && 'id' in message.message && typeof message.message.id === 'string'
        ? message.message.id
        : undefined;
    if (responseId) {
      const prev = usageByResponseId.get(responseId);
      if (!prev || scoreUsage(usage) >= scoreUsage(prev)) {
        usageByResponseId.set(responseId, usage);
      }
    } else {
      anonymousUsages.push(usage);
    }
  }

  let latestResponseId: string | undefined;
  for (const [respId, usage] of usageByResponseId.entries()) {
    latestResponseId = respId;
    const inputTotal =
      (usage.input_tokens as number) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
    if (inputTotal > 0) {
      // Input is cumulative per Claude turn — keep high-water across turns.
      tracker.latestInputTokens = Math.max(tracker.latestInputTokens, inputTotal);
    }
    const outputTokens = usage.output_tokens as number;
    if (typeof outputTokens === 'number' && outputTokens > 0) {
      tracker.cumulativeOutputTokens += outputTokens;
    }
  }
  for (const usage of anonymousUsages) {
    const inputTotal =
      (usage.input_tokens as number) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
    if (inputTotal > 0) {
      tracker.latestInputTokens = Math.max(tracker.latestInputTokens, inputTotal);
    }
    const outputTokens = usage.output_tokens as number;
    if (typeof outputTokens === 'number' && outputTokens > 0) {
      tracker.cumulativeOutputTokens += outputTokens;
    }
  }
  if (latestResponseId !== undefined && latestResponseId !== tracker.lastStampedResponseId) {
    tracker.lastStampedResponseId = latestResponseId;
    tracker.streamedTokenEstimate = Math.max(
      0,
      tracker.streamedTokenEstimate - tracker.streamedTokenEstimateAtResponseStart,
    );
    tracker.streamedTokenEstimateAtResponseStart = 0;
  }
}

/**
 * Content-length fingerprint for a message so we can reuse cached estimates
 * when the object is mutated in place (streaming usage/content updates) or
 * when the prefix of the array is stable across ticks.
 */
function messageContentLen(message: Message): number {
  try {
    const content = (message as { message?: { content?: unknown } }).message?.content;
    if (typeof content === 'string') return content.length;
    if (Array.isArray(content)) {
      let n = 0;
      for (const block of content) {
        if (typeof block === 'string') n += block.length;
        else if (block && typeof block === 'object') {
          const b = block as { text?: string; thinking?: string; input?: unknown };
          if (typeof b.text === 'string') n += b.text.length;
          if (typeof b.thinking === 'string') n += b.thinking.length;
          if (b.input !== undefined) {
            // Cheap structural size — avoid full JSON stringify of huge inputs.
            n += typeof b.input === 'string' ? b.input.length : 64;
          }
        }
      }
      return n;
    }
  } catch {
    // ignore
  }
  return 0;
}

/**
 * Estimate content tokens with a per-tracker cache so repeated progress ticks
 * on a long transcript do not re-walk every prior message (O(n²) over a turn).
 */
export function estimateContentTokensCached(tracker: ProgressTracker, messages: readonly Message[]): number {
  if (!tracker.contentEstimateCache) {
    tracker.contentEstimateCache = new WeakMap();
  }
  const cache = tracker.contentEstimateCache;
  let total = 0;
  for (const message of messages) {
    const len = messageContentLen(message);
    // WeakMap keys must be objects; non-object messages fall through to estimate.
    // contentLen invalidates when streaming mutates text in place.
    if (message && typeof message === 'object') {
      const hit = cache.get(message);
      if (hit && hit.contentLen === len) {
        total += hit.tokens;
        continue;
      }
      const tokens = roughTokenCountEstimationForMessages([message]);
      cache.set(message, { contentLen: len, tokens });
      total += tokens;
    } else {
      total += roughTokenCountEstimationForMessages([message]);
    }
  }
  return total;
}

export function getProgressUpdate(tracker: ProgressTracker, messages?: readonly Message[]): AgentProgress {
  let tokenCount = getTokenCountFromTracker(tracker);
  // Gateways / partial streams often leave usage at zeros for long stretches,
  // or only attach usage on an early sibling while later content has zero
  // usage. Always take max(usage, contentEstimate) so the footer keeps
  // growing when the agent is clearly producing tokens after a non-zero
  // first update (no-regress alone would freeze on the early usage total).
  if (messages && messages.length > 0) {
    const estimated = estimateContentTokensCached(tracker, messages);
    if (estimated > tokenCount) {
      tokenCount = estimated;
    }
  }
  return {
    toolUseCount: tracker.toolUseCount,
    tokenCount,
    lastActivity:
      tracker.recentActivities.length > 0 ? tracker.recentActivities[tracker.recentActivities.length - 1] : undefined,
    recentActivities: [...tracker.recentActivities],
  };
}

/**
 * Schedule a progress rebuild after the current stream turn yields.
 *
 * First-party streaming yields AssistantMessage at content_block_stop with
 * partial/zero usage, then mutates `message.message.usage` in place when
 * message_delta arrives — often with no further yields until the next tool
 * result / API turn. Without a deferred rebuild, the footer freezes at the
 * first non-zero (or zero) snapshot for the entire tool-execution gap.
 *
 * Multiple delays: some proxies attach usage slightly after the local event
 * loop drains microtasks; re-probe at 0/50/250ms while still on the same turn.
 */
/**
 * Per-task deferred rebuild timers. Each schedule cancels prior timers for the
 * same taskId so long agents do not pile O(n) rebuildProgressFromMessages.
 * Generation tokens also invalidate in-flight queueMicrotask callbacks that
 * clearTimeout cannot cancel.
 */
type DeferredProgressRebuildSessionState = {
  timers: Map<string, ReturnType<typeof setTimeout>[]>;
  generation: Map<string, number>;
};

const deferredProgressRebuildBySession = new RootSessionSlot<DeferredProgressRebuildSessionState>(() => ({
  timers: new Map<string, ReturnType<typeof setTimeout>[]>(),
  generation: new Map<string, number>(),
}));

function getDeferredProgressRebuildState(): DeferredProgressRebuildSessionState {
  return deferredProgressRebuildBySession.of(getBootstrapSession());
}

/** Cancel deferred progress rebuild timers for one agent (complete/kill/fail). */
export function clearDeferredAgentProgressRebuild(taskId: string, opts?: { prune?: boolean }): void {
  const state = getDeferredProgressRebuildState();
  const timers = state.timers.get(taskId);
  if (timers) {
    for (const t of timers) clearTimeout(t);
    state.timers.delete(taskId);
  }
  // Bump generation so already-queued microtasks no-op even if timers were empty.
  const nextGen = (state.generation.get(taskId) ?? 0) + 1;
  state.generation.set(taskId, nextGen);
  if (opts?.prune) {
    // Wait two microtask ticks (matching scheduleDeferredAgentProgressRebuild's
    // two-tick queueMicrotask chain) before pruning the generation entry so no
    // in-flight microtask can observe a recycled generation while preventing
    // unbounded Map growth across long sessions.
    queueMicrotask(() => {
      queueMicrotask(() => {
        if (state.generation.get(taskId) === nextGen && !state.timers.has(taskId)) {
          state.generation.delete(taskId);
        }
      });
    });
  }
}

/** @internal test helper — clear all deferred rebuild timers. */
export function clearAllDeferredAgentProgressRebuildsForTests(): void {
  const state = deferredProgressRebuildBySession.peek(getBootstrapSession());
  if (!state) return;
  for (const taskId of [...new Set([...state.timers.keys(), ...state.generation.keys()])]) {
    clearDeferredAgentProgressRebuild(taskId);
  }
  state.generation.clear();
}

export function scheduleDeferredAgentProgressRebuild(
  taskId: string,
  tracker: ProgressTracker,
  messages: readonly Message[],
  setAppState: SetAppState,
  resolveActivityDescription?: ActivityDescriptionResolver,
  tools?: Tools,
): void {
  clearDeferredAgentProgressRebuild(taskId);
  const state = getDeferredProgressRebuildState();
  const generation = (state.generation.get(taskId) ?? 0) + 1;
  state.generation.set(taskId, generation);
  const rootSessionRef = new WeakRef(getBootstrapSession().root);
  const runImpl = (): void => {
    // Cancelled by clearDeferred / re-schedule (microtasks are not clearTimeout-able).
    if (state.generation.get(taskId) !== generation) return;
    // Skip after task left running (complete/kill/fail), even if a timeout races.
    let stillRunning = false;
    setAppState(prev => {
      const t = prev.tasks?.[taskId];
      stillRunning = t?.type === 'local_agent' && t.status === 'running';
      return prev;
    });
    if (!stillRunning) return;
    if (state.generation.get(taskId) !== generation) return;
    rebuildProgressFromMessages(tracker, messages, resolveActivityDescription, tools);
    updateAgentProgress(taskId, getProgressUpdate(tracker, messages), setAppState);
  };
  const run = (): void => {
    const session = rootSessionRef.deref();
    if (!session) return;
    runWithSession(session, runImpl);
  };
  // Two ticks: message_delta is applied after the yield returns into the
  // generator; a single queueMicrotask can still race the mutation.
  queueMicrotask(() => {
    queueMicrotask(run);
  });
  const timers: ReturnType<typeof setTimeout>[] = [setTimeout(run, 0), setTimeout(run, 50), setTimeout(run, 250)];
  for (const timer of timers) {
    timer.unref?.();
  }
  state.timers.set(taskId, timers);
}

/**
 * Creates an ActivityDescriptionResolver from a tools list.
 * Looks up the tool by name and calls getActivityDescription if available.
 */
export function createActivityDescriptionResolver(tools: Tools): ActivityDescriptionResolver {
  return (toolName, input) => {
    const tool = findToolByName(tools, toolName);
    return tool?.getActivityDescription?.(input) ?? undefined;
  };
}

export type LocalAgentTaskState = TaskStateBase & {
  type: 'local_agent';
  agentId: string;
  prompt: string;
  /** Official 2.1.327 (#428): true when spawned/woken from a task-notification so UIs omit raw XML. */
  promptIsNotice?: boolean;
  /** Official 2.1.328 (#670): shared first-idle ceiling timestamp propagated across nested subagent waits. */
  backgroundWaitFirstIdle?: number | null;
  selectedAgent?: AgentDefinition;
  agentType: string;
  /** #385 SEA `isBuiltInAgent: Nd(r)`: distinguishes custom agents named `worker` from built-in worker. */
  isBuiltInAgent?: boolean;
  /** densable Sot cwd — spawn working directory (explicit cwd or worktree). */
  cwd?: string;
  /**
   * densable spawnedSubagent — spawn-handle (completed/failed/killed).
   * Not a public API; lifecycle only.
   */
  spawnedSubagent?: SpawnedSubagentHandle;
  /**
   * densable webFetchSavedFiles — built-in web-fetch dirs/paths bag.
   */
  webFetchSavedFiles?: WebFetchSavedFiles;
  /**
   * densable outputFileUnreadable — caller cannot Read/Bash the JSONL transcript.
   */
  outputFileUnreadable?: boolean;
  model?: string;
  /**
   * densable 214: effort stamped at register (from agent definition).
   * Surfaced on subagentStatusLine payload as `effort`.
   */
  effort?: EffortValue;
  activeTaskExecutionContext?: ActiveTaskExecutionContext;
  notificationTargetAgentId?: AgentId;
  abortController?: AbortController;
  unregisterCleanup?: () => void;
  error?: string;
  result?: AgentToolResult;
  progress?: AgentProgress;
  retrieved: boolean;
  messages?: Message[];
  // Track what we last reported for computing deltas
  lastReportedToolCount: number;
  lastReportedTokenCount: number;
  // Whether the task has been backgrounded (false = foreground running, true = backgrounded)
  isBackgrounded: boolean;
  /**
   * densable sqe/Qeo pending queue — objects `{text, origin, isMeta}` (not bare
   * strings). Drained at tool-round boundaries and on Weo stranded resume.
   */
  pendingMessages: PendingAgentMessage[];
  /**
   * densable local_agent isIdle (Yqe D): true only when every in-flight tool is a
   * nested Agent/Task spawn — panel shows "waiting". Not teammate park/idle.
   * false when no tools in flight or any non-Agent tool is running.
   */
  isIdle: boolean;
  // UI is holding this task: blocks eviction, enables stream-append, triggers
  // disk bootstrap. Set by enterTeammateView. Separate from viewingAgentTaskId
  // (which is "what am I LOOKING at") — retain is "what am I HOLDING."
  retain: boolean;
  // Bootstrap has read the sidechain JSONL and UUID-merged into messages.
  // One-shot per retain cycle; stream appends from there.
  diskLoaded: boolean;
  // Panel visibility deadline. undefined = no deadline (running or retained);
  // timestamp = hide + GC-eligible after this time. Set at terminal transition
  // and on unselect; cleared on retain.
  evictAfter?: number;
  /**
   * Official ownerAgentId — parent agent holding this task for keepalive /
   * notification routing (PSu resume + Gge/tB).
   */
  ownerAgentId?: string;
  /** Official parentAgentId — spawn tree parent (adopt rehydrate). */
  parentAgentId?: string;
  /** Official spawnDepth — adopt tree order (r4d sort / ekg merge). */
  spawnDepth?: number;
  /**
   * Official isObserver — observer-activity spawns; ekg merge carries when set.
   */
  isObserver?: boolean;
  /**
   * Official chatEngaged — set when user sends a message to the subagent;
   * keeps completed backgrounded subagents in /tasks unless forfeited.
   */
  chatEngaged?: boolean;
  /**
   * Official chatPinForfeited — set when chat pin is forfeited (e.g. /clear).
   */
  chatPinForfeited?: boolean;
  /**
   * Official keepaliveReasons — Set of reason strings (`workflow:id`,
   * `agent:id`, `bash:id`, `monitor:id`, `flag:idle-window`). Non-empty
   * blocks eviction (zle/tB); Gge adds, tB removes.
   */
  keepaliveReasons?: Set<string>;
  /**
   * Official quietlyParked — parked agent marked notified without a user-facing
   * queue drain (Kle). XV kill of YC+quietlyParked clears notified so BRt can
   * re-notify as killed.
   */
  quietlyParked?: boolean;
  /**
   * Official stoppedByUser (hAe) — user-initiated stop marker.
   */
  stoppedByUser?: boolean;
  /**
   * Official XV killedBy — who initiated the kill. Stamped on status:"killed".
   * BRt summary: parent→"was stopped by Claude", user→"was stopped by user".
   */
  killedBy?: 'user' | 'parent' | 'system';
  /**
   * densable Aye `resuming` CAS gate — set true while resume setup runs
   * (before status becomes running again). Concurrent Aye throws B6 when
   * status==="running" || resuming.
   */
  resuming?: boolean;
  /**
   * Product UX: PSu adopt placeholder is status:"completed" so Aye CAS can
   * claim (must not set resuming/running). Panel treats this as non-done
   * ("resuming") until Aye claim / alreadyCompleted / re-register clears it.
   * Ignored by tryClaimAgentResume.
   */
  adoptResumePending?: boolean;
  /**
   * densable 2.1.218 wvo `forkedSkillName` — skill name that launched this
   * background agent. Used to dedupe live forked-skill duplicates.
   */
  forkedSkillName?: string;
  /**
   * densable handbackContract / bGo — SubagentHandback is armed for this
   * spawn (parent auto + lively_waffle). Image 34 Wr producer.
   */
  handbackContract?: true;
  /** densable handbackRecipient — caller inbox (main or parent agentId). */
  handbackRecipient?: string;
  /** densable handbackBounces. */
  handbackBounces?: number;
  /** densable handbackReport — last delivered payload. */
  handbackReport?: { text: string; warning?: string };
  /** Official 2.1.327 (#427) — last recipient notified that this agent is waiting on own bg work. */
  waitingNoticeRecipient?: string;
  /** Official 2.1.327 (#427) — exact text of the waiting notice delivered to `waitingNoticeRecipient`. */
  waitingNoticeText?: string;
};

/** Official `q0r` (2.1.327 #426) — 30s wait before flagging a permission-blocked agent. */
export const AGENT_PERMISSION_WAIT_THRESHOLD_MS = 30_000;

export type AgentPermissionWaitEntry = {
  agentId: string;
  toolName: string;
  openedAt: number;
};

export type AgentAskNoticeAttachment = {
  type: 'agent_ask_notice';
  lines: string[];
  open: string[];
};

const agentPermissionWaitsByHost = new HostSlot<Map<string, Map<string, AgentPermissionWaitEntry>>>(
  () => new Map<string, Map<string, AgentPermissionWaitEntry>>(),
);

function getAgentPermissionWaitsBySession(): Map<string, Map<string, AgentPermissionWaitEntry>> {
  return agentPermissionWaitsByHost.of(getBootstrapSessionHost());
}

function formatPermissionWaitToolLabel(tool: { name: string; isMcp?: boolean } | string): string {
  if (typeof tool === 'string') {
    if (tool.startsWith('mcp__')) return 'an MCP tool';
    return tool || 'a tool';
  }
  if (tool.isMcp || tool.name.startsWith('mcp__')) return 'an MCP tool';
  return tool.name || 'a tool';
}

/**
 * Official `BSa` (2.1.327 #426) — record that a background agent opened a
 * permission prompt under `requestId` for `tool`. Returns an unregister
 * callback that clears the entry once answered or aborted.
 */
export function registerAgentPermissionWait(
  sessionKey: string,
  requestId: string,
  agentId: string,
  tool: { name: string; isMcp?: boolean } | string,
  openedAt: number = monotonicNowMs(),
): () => void {
  const waitsBySession = getAgentPermissionWaitsBySession();
  let map = waitsBySession.get(sessionKey);
  if (!map) {
    map = new Map();
    waitsBySession.set(sessionKey, map);
  }
  const entry: AgentPermissionWaitEntry = {
    agentId,
    toolName: formatPermissionWaitToolLabel(tool),
    openedAt,
  };
  map.set(requestId, entry);
  return () => {
    const cur = waitsBySession.get(sessionKey);
    if (cur?.get(requestId) === entry) {
      cur.delete(requestId);
      if (cur.size === 0) waitsBySession.delete(sessionKey);
    }
  };
}

export function clearAgentPermissionWaits(sessionKey?: string): void {
  const waitsBySession = agentPermissionWaitsByHost.peek(getBootstrapSessionHost());
  if (!waitsBySession) return;
  if (sessionKey === undefined) {
    waitsBySession.clear();
    return;
  }
  waitsBySession.delete(sessionKey);
}

/** Remove all tracked permission waits belonging to a specific subagent on teardown. */
export function clearAgentPermissionWaitsForAgent(agentId: string): void {
  const waitsBySession = agentPermissionWaitsByHost.peek(getBootstrapSessionHost());
  if (!waitsBySession) return;
  for (const [sessionKey, map] of waitsBySession.entries()) {
    for (const [reqId, entry] of map.entries()) {
      if (entry.agentId === agentId) {
        map.delete(reqId);
      }
    }
    if (map.size === 0) {
      waitsBySession.delete(sessionKey);
    }
  }
}

function getLastAgentAskNoticeOpen(messages: readonly unknown[]): string[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as {
      type?: string;
      subtype?: string;
      attachment?: { type?: string; open?: unknown };
    };
    if (msg?.type === 'system' && msg.subtype === 'compact_boundary') {
      break;
    }
    if (
      msg?.type === 'attachment' &&
      msg.attachment?.type === 'agent_ask_notice' &&
      Array.isArray(msg.attachment.open)
    ) {
      return msg.attachment.open.filter((id): id is string => typeof id === 'string').sort();
    }
  }
  return [];
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Official `WDe` (2.1.327 #426) — build an `agent_ask_notice` attachment when
 * one or more running background agents have waited >= 30s on a permission
 * prompt, or emit a clearing notice once none are waiting anymore.
 */
export function getAgentAskNoticeAttachment(
  sessionKey: string,
  registry: Pick<TaskRegistry, 'get'>,
  messages: readonly unknown[],
  recentMessages: readonly unknown[] = messages,
  nowMs: number = monotonicNowMs(),
): AgentAskNoticeAttachment[] {
  const entries = agentPermissionWaitsByHost.peek(getBootstrapSessionHost())?.get(sessionKey);
  const open: string[] = [];
  const lines: string[] = [];
  if (entries && entries.size > 0) {
    for (const [requestId, { agentId, toolName, openedAt }] of entries) {
      const task = registry.get(agentId);
      if (
        nowMs - openedAt >= AGENT_PERMISSION_WAIT_THRESHOLD_MS &&
        isLocalAgentTask(task) &&
        (task.status === 'running' || isParkedKeepaliveAgent(task))
      ) {
        open.push(requestId);
        const starter = task.parentAgentId === undefined ? '' : ` (started by agent ${task.parentAgentId})`;
        lines.push(`Agent ${agentId}${starter} is waiting for permission to use ${toolName}.`);
      }
    }
  }
  const sortedOpen = [...open].sort();
  if (
    arraysEqual(sortedOpen, getLastAgentAskNoticeOpen(messages)) &&
    (recentMessages === messages || arraysEqual(sortedOpen, getLastAgentAskNoticeOpen(recentMessages)))
  ) {
    return [];
  }
  if (open.length === 0) {
    lines.push('No agent is known to be waiting for permission now.');
  } else {
    lines.push(
      'An agent that is waiting cannot go on until the user answers its permission prompt. A chat message from the user or from you does not answer it. Tell the user which agents are waiting. This list replaces any earlier one.',
    );
  }
  return [{ type: 'agent_ask_notice', lines, open }];
}

function initAgentTaskOutput(agentId: string): void {
  if (isDisklessActive()) {
    return;
  }
  if (isTranscriptPersistenceDisabled()) {
    void initTaskOutput(agentId);
    return;
  }
  void initTaskOutputAsSymlink(agentId, getAgentTranscriptPath(asAgentId(agentId)));
}

function evictAgentTaskOutputIfPersistent(taskId: string): void {
  if (!isTranscriptPersistenceDisabled()) {
    void evictTaskOutput(taskId);
  }
}

/**
 * densable Yqe D: `te = $.size>0 && $.size===N.size`
 * N = all in-flight tool_use ids; $ = subset whose name is Agent (or legacy Task).
 * isIdle only when parent is blocked solely on nested agent tool results.
 */
export function computeLocalAgentIsIdle(
  inFlightToolUseIds: ReadonlySet<string>,
  nestedAgentToolUseIds: ReadonlySet<string>,
): boolean {
  return nestedAgentToolUseIds.size > 0 && nestedAgentToolUseIds.size === inFlightToolUseIds.size;
}

/** densable Sot/OSu/Yqe — stamp isIdle without churning AppState when unchanged. */
export function updateLocalAgentIsIdle(taskId: string, isIdle: boolean, setAppState: SetAppState): void {
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => {
    if (task.isIdle === isIdle) return task;
    return { ...task, isIdle };
  });
}

/** Official 2.1.328 (#669): allow parked keepalive waits in interactive mode or when subagent-wait-for-own-subagents is active. */
function allowsParkedSubagentKeepalive(): boolean {
  return !getIsNonInteractiveSession() || shouldSubagentWaitForOwnSubagents({ isNonInteractive: true });
}

export function isLocalAgentTask(task: unknown): task is LocalAgentTaskState {
  return typeof task === 'object' && task !== null && 'type' in task && task.type === 'local_agent';
}

/**
 * densable Aye CAS:
 *   if (Wl(_)) {
 *     pe=false; update: if status==="running"||resuming return same; else pe=true, resuming:!0
 *     if (!pe) throw B6("already running or being resumed")
 *   }
 * No-op (ok) when task is not in registry (cold resume from disk only).
 * Returns true if claim applied (or no task to claim); false if blocked.
 *
 * Prefer passing getAppState so missing-task short-circuit matches densable Wl(_).
 */
export function tryClaimAgentResume(agentId: string, setAppState: SetAppState, getAppState?: () => AppState): boolean {
  // Peek: no local_agent task → densable skips CAS entirely (cold disk resume).
  // Prefer getAppState when provided so blocked (running/resuming) short-circuits
  // without a write; update path still enforces CAS under concurrent setAppState.
  if (getAppState) {
    const cur = getAppState().tasks?.[agentId];
    if (!isLocalAgentTask(cur)) return true;
    if (cur.status === 'running' || cur.resuming) return false;
  }

  let claimed = false;
  let seen = false;
  updateTaskState<LocalAgentTaskState>(agentId, setAppState, task => {
    seen = true;
    if (task.status === 'running' || task.resuming) {
      return task;
    }
    claimed = true;
    // Clear adopt placeholder when CAS takes over (resuming is the setup gate).
    return { ...task, resuming: true, adoptResumePending: false };
  });
  // Missing task → densable Wl(_) false → cold resume ok.
  // Seen but not claimed → blocked (running/resuming). Never treat blocked as cold.
  if (!seen) return true;
  return claimed;
}

/**
 * densable Aye S(): clear resuming flag after failed setup paths.
 *   g.update(e, pe => pe.resuming ? {...pe, resuming:!1} : pe)
 */
export function clearAgentResuming(agentId: string, setAppState: SetAppState): void {
  updateTaskState<LocalAgentTaskState>(agentId, setAppState, task => {
    if (!task.resuming && !task.adoptResumePending) return task;
    return { ...task, resuming: false, adoptResumePending: false };
  });
}

/**
 * Panel "active" for local_agent: non-terminal, or densable YC keepalive hold,
 * or product adopt/Aye in-flight (completed placeholder + resuming CAS).
 * Does not affect tryClaimAgentResume (CAS still only running||resuming).
 */
export function isLocalAgentPanelActive(task: LocalAgentTaskState): boolean {
  if (task.status === 'running') return true;
  if (task.resuming || task.adoptResumePending) return true;
  if (task.status === 'completed' && (task.keepaliveReasons?.size ?? 0) > 0) {
    return true;
  }
  return false;
}

/**
 * A local_agent task that the CoordinatorTaskPanel manages (not main-session).
 * For ants, these render in the panel instead of the background-task pill.
 * This is the ONE predicate that all pill/panel filters must agree on — if
 * the gate changes, change it here.
 */
export function isPanelAgentTask(t: unknown): t is LocalAgentTaskState {
  return isLocalAgentTask(t) && t.agentType !== 'main-session';
}

/**
 * densable OH(task): local_agent && isObserver===true
 */
export function isObserverAgentTask(t: unknown): t is LocalAgentTaskState {
  return isLocalAgentTask(t) && t.isObserver === true;
}

/**
 * densable Beo(child, ancestorId, tasks): walk child.parentAgentId chain for ancestor.
 * Used by H1e parked cascade and ySr/gtf panel descendant kill.
 */
export function isDescendantAgentOf(
  child: { parentAgentId?: string },
  ancestorId: string | undefined | null,
  tasks: Record<string, TaskState | undefined>,
): boolean {
  if (!ancestorId) return false;
  const seen = new Set<string>();
  let cursor: string | undefined = typeof child.parentAgentId === 'string' ? child.parentAgentId : undefined;
  while (cursor && !seen.has(cursor)) {
    if (cursor === ancestorId) return true;
    seen.add(cursor);
    const node = tasks[cursor];
    cursor =
      node !== undefined &&
      node.type === 'local_agent' &&
      typeof (node as LocalAgentTaskState).parentAgentId === 'string'
        ? (node as LocalAgentTaskState).parentAgentId
        : undefined;
  }
  return false;
}

/**
 * densable Gzg(e, agentType): persist stoppedByUser on agent sidecar meta.
 * Fire-and-forget; inaccessible FS is logged and swallowed.
 */
export async function persistAgentStoppedByUser(taskId: string, agentType: string): Promise<void> {
  try {
    const id = asAgentId(taskId);
    const prev = await readAgentMetadata(id);
    if (prev?.stoppedByUser) return;
    await writeAgentMetadata(id, {
      ...(prev ?? { agentType }),
      agentType: prev?.agentType ?? agentType,
      stoppedByUser: true,
    });
  } catch (e) {
    logForDebugging(`failed to persist stop marker for ${taskId}: ${String(e)}`);
  }
}

/**
 * densable hAe(id, registry): stamp stoppedByUser in-memory + Gzg disk sidecar.
 */
export function markAgentStoppedByUser(taskId: string, setAppState: SetAppState): void {
  let agentType: string | undefined;
  let shouldPersist = false;
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => {
    if (task.stoppedByUser) return task;
    shouldPersist = true;
    agentType = typeof task.agentType === 'string' && task.agentType.length > 0 ? task.agentType : 'general-purpose';
    return { ...task, stoppedByUser: true };
  });
  if (shouldPersist && agentType) {
    void persistAgentStoppedByUser(taskId, agentType);
  }
}

/**
 * densable Aye clear of disk stoppedByUser when userInitiated resume proceeds.
 */
export async function clearAgentStoppedByUser(taskId: string): Promise<void> {
  try {
    const id = asAgentId(taskId);
    const prev = await readAgentMetadata(id);
    if (!prev?.stoppedByUser) return;
    const { stoppedByUser: _cleared, ...rest } = prev;
    await writeAgentMetadata(id, rest);
  } catch (e) {
    logForDebugging(`failed to clear stop marker for ${taskId}: ${String(e)}`);
  }
}

/**
 * densable gtf(parentTask, registry, {source}): kill running/YC descendants
 * whose parentAgentId chain reaches parent.agentId.
 * Panel kill (ySr) always cascades; H1e only when target was zle/YC.
 * densable: source=user && OH → Fjr observer tombstone before kill.
 */
export function killDescendantAgents(
  parent: { id: string; agentId?: string },
  getAppState: () => Pick<AppState, 'tasks'> | AppState,
  setAppState: SetAppState,
  opts?: { source?: 'user' | 'system'; killedBy?: 'user' | 'parent' | 'system' },
): void {
  const ancestorId = parent.agentId ?? parent.id;
  const tasks = getAppState().tasks ?? {};
  const source = opts?.source ?? 'user';
  const killedBy = opts?.killedBy ?? 'user';
  for (const child of Object.values(tasks)) {
    if (!isLocalAgentTask(child) || child.id === parent.id) continue;
    const live = child.status === 'running' || isParkedKeepaliveAgent(child);
    if (!live) continue;
    if (!isDescendantAgentOf(child, ancestorId, tasks)) continue;
    // densable gtf: if source===user && OH → Fjr
    if (source === 'user' && isObserverAgentTask(child)) {
      void stopObserverPairing(child.id, {
        agentType: typeof child.agentType === 'string' ? child.agentType : undefined,
      }).catch(() => {});
    }
    // densable: hAe when source===user || !OH — for OH, only user stamps
    if (source === 'user' || !isObserverAgentTask(child)) {
      markAgentStoppedByUser(child.id, setAppState);
    }
    // densable gtf: Kle then XV — mark notified to suppress noise on cascade
    markAgentsNotified(child.id, setAppState);
    killAsyncAgent(child.id, createTaskRegistry(getAppState as () => AppState, setAppState), killedBy);
  }
}

/**
 * densable Yeo(parentId, registry):
 *   if parent is local_agent && agentType !== "main-session" → parentId else void 0
 *
 * densable Sot/OSu/mid-bg/BRt then do `Yeo(parent) ?? mi()`. This helper is Yeo
 * only — callers fall through to getMainThreadAgentId() (AgentTool spawn,
 * BRt/enqueue). Official AL is agentId===mi().
 */
export function resolvePanelOwnerAgentId(
  parentAgentId: string | undefined | null,
  getAppState: () => Pick<AppState, 'tasks'> | AppState,
): string | undefined {
  if (!parentAgentId) return undefined;
  const t = getAppState().tasks?.[parentAgentId];
  return isPanelAgentTask(t) ? parentAgentId : undefined;
}

/**
 * Official O1r — resolve the panel parent agent task ID for a task.
 */
export function getPanelParentAgentId(
  task: Pick<TaskStateBase, 'type'> & {
    parentAgentId?: string;
    spawnerAgentId?: string;
    agentId?: string;
  },
  tasks: Record<string, TaskStateBase | undefined>,
): string | undefined {
  let parentId: string | undefined;
  switch (task.type) {
    case 'local_agent':
      parentId = task.parentAgentId;
      break;
    case 'local_workflow':
      parentId = task.spawnerAgentId;
      break;
    case 'local_bash':
    case 'monitor_mcp':
    case 'monitor_ws':
      parentId = task.agentId;
      break;
    default:
      return undefined;
  }
  if (parentId === undefined) return undefined;
  const parent = tasks[parentId];
  if (!isPanelAgentTask(parent)) return undefined;
  return (parent as LocalAgentTaskState).isObserver === true ? undefined : parentId;
}

const chatPinForfeitedAgentIdsBySession = new RootSessionSlot<Set<string>>(() => new Set<string>());

function getChatPinForfeitedAgentIds(): Set<string> {
  return chatPinForfeitedAgentIdsBySession.of(getBootstrapSession());
}

/**
 * Official m4 — true when a completed backgrounded subagent was engaged in chat
 * by the user and should remain in /tasks without an eviction deadline.
 */
export function isChatEngagedAgent(task: TaskStateBase | undefined): boolean {
  if (!task || task.type !== 'local_agent' || task.status !== 'completed') {
    return false;
  }
  const agent = task as LocalAgentTaskState;
  return (
    agent.agentType !== 'main-session' &&
    agent.isBackgrounded === true &&
    agent.isObserver !== true &&
    agent.evictAfter !== 0 &&
    agent.chatEngaged === true &&
    agent.chatPinForfeited !== true
  );
}

/**
 * Official dqi — mark a local_agent task as chat-engaged (unless forfeited).
 */
export function markAgentChatEngaged(taskId: string, registry: TaskRegistry): void {
  registry.update<LocalAgentTaskState>(taskId, task =>
    task.chatEngaged === true || task.chatPinForfeited === true ? task : { ...task, chatEngaged: true },
  );
}

/**
 * Official pMs — true if the agent or any parent/owner has forfeited its chat pin.
 */
export function hasForfeitedChatPin(
  task: LocalAgentTaskState,
  tasks: Record<string, TaskStateBase | undefined>,
): boolean {
  for (const key of ['parentAgentId', 'ownerAgentId'] as const) {
    const id = task[key];
    if (typeof id !== 'string' || !Object.hasOwn(tasks, id)) continue;
    const parent = tasks[id] as LocalAgentTaskState | undefined;
    if (parent?.chatPinForfeited === true) return true;
  }
  return (
    typeof task.agentId === 'string' &&
    (chatPinForfeitedAgentIdsBySession.peek(getBootstrapSession())?.has(task.agentId) ?? false)
  );
}

/**
 * Official pci — forfeit chat pins across tasks, scheduling eviction for completed
 * chat-engaged agents that have no other keepalive/retain holds.
 */
export function forfeitChatPins(
  tasks: { [taskId: string]: TaskState },
  now: number = Date.now(),
  graceMs: number = 30_000,
): { [taskId: string]: TaskState } {
  let next: { [taskId: string]: TaskState } | undefined;
  for (const [id, raw] of Object.entries(tasks)) {
    if (!isLocalAgentTask(raw) || raw.chatPinForfeited === true) continue;
    const wasEngaged = isChatEngagedAgent(raw);
    next ??= { ...tasks };
    next[id] = {
      ...raw,
      chatPinForfeited: true,
      ...(wasEngaged && !raw.retain && (raw.keepaliveReasons?.size ?? 0) === 0
        ? {
            evictAfter: raw.endTime === undefined ? now : Math.max(now, raw.endTime + graceMs),
          }
        : {}),
    } as LocalAgentTaskState;
  }
  return next ?? tasks;
}

/**
 * Official `ova` (`chunk@294254613.js @5694156`): forfeit all chat pins in
 * AppState, record forfeited agentIds, and clear `waitingNoticeRecipient` on
 * every local agent task so conversation switches/clears don't retain stale pins.
 */
export function forfeitAllChatPins(setAppState: SetAppState, now: number = Date.now()): void {
  setAppState(prev => {
    const forfeitedIds = getChatPinForfeitedAgentIds();
    for (const raw of Object.values(prev.tasks)) {
      if (isLocalAgentTask(raw) && raw.agentId) {
        forfeitedIds.add(raw.agentId);
      }
    }
    let nextTasks = forfeitChatPins(prev.tasks, now);
    for (const [id, raw] of Object.entries(nextTasks)) {
      if (isLocalAgentTask(raw) && raw.waitingNoticeRecipient !== undefined) {
        nextTasks = {
          ...nextTasks,
          [id]: { ...raw, waitingNoticeRecipient: undefined },
        };
      }
    }
    return nextTasks === prev.tasks ? prev : { ...prev, tasks: nextTasks };
  });
}

/**
 * densable sqe(e,t,r,n={}): append `{text, origin, isMeta:n.isMeta??!1}`.
 * Overload accepts a full entry (re-queue path after Qeo) or text + opts.
 */
export function queuePendingMessage(
  taskId: string,
  msg: PendingAgentMessageContent | PendingAgentMessage,
  setAppState: (f: (prev: AppState) => AppState) => void,
  opts?: QueuePendingMessageOpts,
): void {
  const isRawContent = typeof msg === 'string' || Array.isArray(msg);
  const origin = isRawContent ? opts?.origin : msg.origin;
  const shownAs = (isRawContent ? opts?.shownAs : msg.shownAs) ?? (origin?.kind === 'human' ? randomUUID() : undefined);
  const entry: PendingAgentMessage = isRawContent
    ? {
        text: msg,
        ...(origin !== undefined ? { origin } : {}),
        isMeta: opts?.isMeta ?? false,
        ...(shownAs !== undefined ? { shownAs } : {}),
      }
    : {
        text: msg.text,
        ...(origin !== undefined ? { origin } : {}),
        isMeta: msg.isMeta ?? false,
        ...(shownAs !== undefined ? { shownAs } : {}),
      };
  let taskFound = false;
  let isRunningBackgrounded = false;
  let waitingNoticeRecipientToClear: string | undefined;
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => {
    taskFound = true;
    isRunningBackgrounded = task.status === 'running' && task.isBackgrounded === true;
    if (task.waitingNoticeRecipient !== undefined) {
      waitingNoticeRecipientToClear = task.waitingNoticeRecipient;
    }
    return {
      ...task,
      ...(origin?.kind === 'human' && task.chatEngaged !== true && task.chatPinForfeited !== true
        ? { chatEngaged: true }
        : {}),
      pendingMessages: [...task.pendingMessages, entry],
    };
  });

  if (!taskFound) {
    const activeHandoff = getActiveBackgroundHandoffState();
    if (activeHandoff) {
      const textMsg = typeof entry.text === 'string' ? entry.text : JSON.stringify(entry.text);
      deliverMessageToHandedOffSubagent(activeHandoff, taskId, textMsg);
    }
  }

  // Official 2.1.327 (#427): clear any deduped waiting-notice recipient when a
  // new message is queued to the agent so the next waiting notice wakes the
  // caller again.
  if (waitingNoticeRecipientToClear !== undefined) {
    let stateSnapshot: AppState | undefined;
    setAppState(prev => {
      stateSnapshot = prev;
      return prev;
    });
    if (stateSnapshot) {
      clearAgentWaitingNotice(
        taskId,
        waitingNoticeRecipientToClear,
        createTaskRegistry(() => stateSnapshot!, setAppState),
      );
    }
  }

  // #1591: When queuing a message for a running backgrounded agent, move any
  // foreground shell command it is currently running to the background so the
  // message can be delivered earlier without stopping the command.
  if (isRunningBackgrounded) {
    try {
      const { backgroundTask } =
        require('../LocalShellTask/LocalShellTask.js') as typeof import('../LocalShellTask/LocalShellTask.js');
      const { isLocalShellTask } =
        require('../LocalShellTask/guards.js') as typeof import('../LocalShellTask/guards.js');
      let foregroundShellIds: string[] = [];
      setAppState(prev => {
        foregroundShellIds = Object.keys(prev.tasks).filter(id => {
          const t = prev.tasks[id];
          return isLocalShellTask(t) && t.agentId === taskId && !t.isBackgrounded && Boolean(t.shellCommand);
        });
        return prev;
      });
      if (foregroundShellIds.length > 0) {
        let latestState: AppState | undefined;
        setAppState(prev => {
          latestState = prev;
          return prev;
        });
        if (latestState) {
          const registry = createTaskRegistry(() => latestState!, setAppState);
          for (const shellId of foregroundShellIds) {
            backgroundTask(shellId, registry);
          }
        }
      }
    } catch {
      // best-effort: do not fail queuePendingMessage if shell backgrounding is unavailable
    }
  }
}

/**
 * Official 2.1.331 `yNn` (@321358559): append a message to `AppState.transcripts[taskId]`
 * so it appears in the viewed transcript immediately (even before task registration).
 * Caller constructs the Message (breaks the messages.ts cycle).
 * queuePendingMessage and resumeAgentBackground route the prompt to the
 * agent's API input; this mirrors it onto the transcript store.
 */
export function appendMessageToLocalAgent(
  taskId: string,
  message: Message,
  setAppState: (f: (prev: AppState) => AppState) => void,
): void {
  updateTaskTranscriptMessage(taskId, message, setAppState);
}

/**
 * densable Qeo: drain and clear pendingMessages; returns entry objects.
 *
 * Product fortification vs gold snapshot-then-clear:
 * Capture + clear inside a single setAppState updater so concurrent drains
 * cannot both return the same batch (read→clear race). Callers still rely on
 * tryClaimAgentResume / B6 for resume serialization; this only hardens drain.
 */
export function drainPendingMessages(
  taskId: string,
  getAppState: () => AppState,
  setAppState: (f: (prev: AppState) => AppState) => void,
): PendingAgentMessage[] {
  // Fast path: avoid setAppState when already empty (same as densable early return).
  const peek = getAppState().tasks?.[taskId];
  if (!isLocalAgentTask(peek) || peek.pendingMessages.length === 0) {
    return [];
  }
  let drained: PendingAgentMessage[] = [];
  let waitingNoticeRecipientToClear: string | undefined;
  setAppState(prev => {
    const task = prev.tasks?.[taskId];
    if (!isLocalAgentTask(task) || task.pendingMessages.length === 0) {
      return prev;
    }
    drained = task.pendingMessages;
    if (task.waitingNoticeRecipient !== undefined) {
      waitingNoticeRecipientToClear = task.waitingNoticeRecipient;
    }
    return {
      ...prev,
      tasks: {
        ...prev.tasks,
        [taskId]: {
          ...task,
          pendingMessages: [],
        },
      },
    };
  });
  if (waitingNoticeRecipientToClear !== undefined) {
    clearAgentWaitingNotice(taskId, waitingNoticeRecipientToClear, createTaskRegistry(getAppState, setAppState));
  }
  return drained;
}

/**
 * Enqueue an agent notification to the message queue.
 */
async function getLinkedTaskCompletionHint(
  taskId: string,
  status: 'completed' | 'failed' | 'killed',
  linkedTaskListId?: string,
): Promise<string | undefined> {
  if (status !== 'completed') {
    return undefined;
  }

  for (const taskListId of getCompletionHintTaskListIds(linkedTaskListId)) {
    const taskList = await listTasks(taskListId);
    const linkedTask = taskList.find(task => {
      const metadata = getTaskExecutionMetadata(task);
      return metadata?.linkedBackgroundTaskId === taskId;
    });
    if (!linkedTask || linkedTask.status !== 'in_progress') {
      continue;
    }

    const shouldSuggest = await markTaskCompletionSuggested(taskListId, linkedTask.id, taskId);
    if (!shouldSuggest) {
      return undefined;
    }

    return `Background task for task #${linkedTask.id} has completed. If the work is done, call TaskUpdate with status: "completed" before proceeding.`;
  }

  return undefined;
}

function getCompletionHintTaskListIds(linkedTaskListId: string | undefined): string[] {
  const currentTaskListId = getTaskListId();
  return linkedTaskListId && linkedTaskListId !== currentTaskListId
    ? [linkedTaskListId, currentTaskListId]
    : [currentTaskListId];
}

/**
 * densable K3(n, s, r): claim a one-shot task-notification.
 * `r.skipStampIfRunning && status==="running"` claims without stamping `notified`.
 */
function claimAgentNotification(
  taskId: string,
  registry: TaskRegistry,
  opts?: { skipStampIfRunning?: boolean },
): { claimed: boolean; task: LocalAgentTaskState | undefined } {
  let claimed = false;
  let task: LocalAgentTaskState | undefined;
  registry.update<LocalAgentTaskState>(taskId, t => {
    task = t;
    if (t.notified) return t;
    claimed = true;
    if (opts?.skipStampIfRunning && t.status === 'running') return t;
    return { ...t, notified: true };
  });
  return { claimed, task };
}

/**
 * Official lAr — true when a completed backgrounded agent is still waiting on
 * its own background work (monitors, workflows, or bash tasks).
 */
export function isAgentWaitingOnOwnBackgroundWork(task: TaskState | undefined): boolean {
  if (!isLocalAgentTask(task) || !task.isBackgrounded || task.status !== 'completed') {
    return false;
  }
  for (const reason of task.keepaliveReasons ?? []) {
    if (reason.startsWith('monitor:') || reason.startsWith('workflow:') || reason.startsWith('bash:')) {
      return true;
    }
  }
  return false;
}

/**
 * Official `m7n` (2.1.327 #427) — clear a task's deduped waiting-notice
 * recipient when the caller sends it a message so the next waiting notice
 * wakes the caller again.
 */
export function clearAgentWaitingNotice(taskId: string, recipientId: string, registry: TaskRegistry): void {
  registry.update<LocalAgentTaskState>(taskId, task =>
    task.waitingNoticeRecipient === recipientId
      ? { ...task, waitingNoticeRecipient: undefined, waitingNoticeText: undefined }
      : task,
  );
}

/** Official `dno` — placeholder text when an agent stopped waiting on its own bg work without a report. */
export const HANDBACK_WAITING_PLACEHOLDER =
  'This agent stopped with background work of its own still running and has not delivered a report yet.';

export async function enqueueAgentNotification({
  taskId,
  description,
  status,
  killedBy,
  error,
  finalMessage,
  maxTurnsReached,
  usage,
  usageLimit,
  toolUseId,
  worktreePath,
  worktreeBranch,
  ownerAgentId,
  handbackRecipient,
  pointsAtStandingReport = false,
  unreadMessages = 0,
  registry,
}: {
  taskId: string;
  description: string;
  status: 'completed' | 'failed' | 'killed';
  /** densable 2.1.246 #54 `a` — when set, completed summary is the partial-turn string. */
  maxTurnsReached?: number;
  /**
   * Official BRt killedBy — only affects killed summary:
   * parent→"was stopped by Claude", user→"was stopped by user", else "was stopped".
   */
  killedBy?: 'user' | 'parent' | 'system';
  error?: string;
  finalMessage?: string;
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
  /** Official E?.limits — when stopped by a usage limit. */
  usageLimit?: {
    resetsAt?: number;
    rateLimitType?: string;
  };
  toolUseId?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  /**
   * densable BRt `ownerAgentId` fallback when task.ownerAgentId missing
   * (XV re-notify path stamps it).
   */
  ownerAgentId?: string;
  /** Official 2.1.327 (#427) — recipient of standing SubagentHandback report. */
  handbackRecipient?: string;
  /** Official 2.1.327 (#427) — true when interim completion points at a standing report. */
  pointsAtStandingReport?: boolean;
  /** Official 2.1.327 (#427) — unread follow-up messages count. */
  unreadMessages?: number;
  /** densable Put `taskRegistry` — required Xm. */
  registry: TaskRegistry;
}): Promise<void> {
  // densable K3 / Put: claim without stamping `notified` while status==="running"
  // (skipStampIfRunning:!0). Duplicate skip is notified:true or non-running stamp.
  //
  // BRt owner notify — INTENTIONAL fortify over densable Iut YC-as-busy
  // (do not restore gold Iut): ownerBusy = YC(parked)||running hangs a parent
  // that park-on-keepalive deferred BRt. Local running-only hang fork:
  //   1. K3 claim; capture owner
  //   2. hold KA (skip tB) ONLY while owner.status==="running" (can drain)
  //   3. YC-parked / terminal / missing owner → always tB
  //   4. route to owner only when running; else main-thread
  //   5. after tB, if parked owner now has no live agent: children and never
  //      notified → fire deferred parent completion BRt + Zeo rewire
  const { claimed, task: claimedTask } = claimAgentNotification(taskId, registry, {
    skipStampIfRunning: true,
  });
  let owner = claimedTask?.ownerAgentId ?? claimedTask?.notificationTargetAgentId;
  const linkedTaskListId = claimedTask?.activeTaskExecutionContext?.taskListId;
  owner ??= ownerAgentId;

  // Hold KA only while owner is still running (can drain mid-turn notifs).
  // YC-parked is NOT busy for hold/route — see deferred parent BRt below.
  let ownerRunning = false;
  let ownerWasParked = false;
  if (owner) {
    const g = registry.get(owner);
    if (g && g.type === 'local_agent') {
      ownerRunning = g.status === 'running';
      ownerWasParked = isParkedKeepaliveAgent(g) && allowsParkedSubagentKeepalive();
    }
  }
  // Skip tB only on first-notify + owner still running.
  // already-notified re-entry and parked/terminal owners always detach.
  if (!(claimed && ownerRunning)) {
    removeKeepaliveReason(owner, agentKeepaliveReason(taskId), registry);
  }

  if (!claimed) {
    // Re-notify / kill paths still tB above; finish park-deferred parent if ready.
    if (owner && ownerWasParked && !ownerRunning) {
      await fireDeferredParkedOwnerCompletion(owner, registry);
    }
    return;
  }

  if (registry.mutateAppState) {
    abortSpeculation(registry.mutateAppState);
  }

  // densable BRt summary wording
  const killedSummary =
    killedBy === 'parent'
      ? 'was stopped by Claude'
      : killedBy === 'user'
        ? 'was stopped by user'
        : error
          ? `was stopped: ${error}`
          : 'was stopped';
  // densable 2.1.246 #54 b2: `_=a?stopped at its ${a}-turn limit…:Pqn`
  const waitingOnOwnWork = status === 'completed' && isAgentWaitingOnOwnBackgroundWork(claimedTask);
  const completedSummary = maxTurnsReached
    ? `stopped at its ${maxTurnsReached}-turn limit (partial result; ${SEND_MESSAGE_TOOL_NAME} to task-id to continue)`
    : waitingOnOwnWork
      ? 'is waiting on its own background work'
      : 'finished';
  const summary =
    status === 'completed'
      ? `Agent "${description}" ${completedSummary}`
      : status === 'failed'
        ? `Agent "${description}" failed: ${error || 'Unknown error'}`
        : `Agent "${description}" ${killedSummary}`;

  const outputPath = isDisklessActive() ? '' : getTaskOutputPath(taskId);
  const toolUseIdLine = toolUseId ? `\n<${TOOL_USE_ID_TAG}>${escapeXml(toolUseId)}</${TOOL_USE_ID_TAG}>` : '';
  const completionHint = await getLinkedTaskCompletionHint(taskId, status, linkedTaskListId);
  const resultWithHint = completionHint ? [finalMessage, completionHint].filter(Boolean).join('\n\n') : finalMessage;
  const validatedResult = validateWorkerResult(resultWithHint, status, description);
  // densable BRt: omit <result> when finalMessage/hint absent
  const resultSection = resultWithHint ? `\n<result>${escapeXml(validatedResult.result ?? '')}</result>` : '';
  // densable BRt: <usage><subagent_tokens>...
  const usageSection = usage
    ? `\n<usage><subagent_tokens>${usage.totalTokens}</subagent_tokens><tool_uses>${usage.toolUses}</tool_uses><duration_ms>${usage.durationMs}</duration_ms></usage>`
    : '';
  const worktreeSection = worktreePath
    ? `\n<${WORKTREE_TAG}><${WORKTREE_PATH_TAG}>${escapeXml(worktreePath)}</${WORKTREE_PATH_TAG}>${worktreeBranch ? `<${WORKTREE_BRANCH_TAG}>${escapeXml(worktreeBranch)}</${WORKTREE_BRANCH_TAG}>` : ''}</${WORKTREE_TAG}>`
    : '';
  const lateMessageNote =
    status === 'completed' &&
    claimedTask &&
    ((claimedTask.pendingMessages?.length ?? 0) > 0 ||
      (unreadMessages > 0 && (claimedTask.status === 'running' || claimedTask.resuming)))
      ? " One or more messages sent to this agent arrived after this run's last step, too late for the result below. The agent is being resumed with them and will notify again. Wait for that notification before resending."
      : '';
  const usageLimitNote = usageLimit
    ? ` This agent's work so far is saved. Once its requests are accepted again, send the agent a message (${SEND_MESSAGE_TOOL_NAME}) to let it continue from where it stopped instead of starting a new agent.`
    : '';
  const baseNote = waitingOnOwnWork
    ? 'This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.'
    : 'A task-notification fires each time this agent stops with no live background children of its own. The user can send it another message and resume it, so the same task-id may notify more than once.';
  const noteSection = `\n<note>${baseNote}${lateMessageNote}${usageLimitNote}</note>`;

  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${escapeXml(taskId)}</${TASK_ID_TAG}>${toolUseIdLine}
<${OUTPUT_FILE_TAG}>${escapeXml(outputPath)}</${OUTPUT_FILE_TAG}>
<${STATUS_TAG}>${status}</${STATUS_TAG}>
<${SUMMARY_TAG}>${escapeXml(summary)}</${SUMMARY_TAG}>${noteSection}${resultSection}${usageSection}${worktreeSection}
</${TASK_NOTIFICATION_TAG}>`;

  // Local route: owner only while running (can drain). Parked/terminal → main.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getMainThreadAgentId } = require('../../bootstrap/state.js') as typeof import('../../bootstrap/state.js');
  const mainThreadId = getMainThreadAgentId();
  const routeAgentId = ownerRunning && owner ? asAgentId(owner) : mainThreadId;

  // Official 2.1.327 (#427): reduce repeat wake-ups in auto mode from agents
  // waiting on their own background commands. When the same waiting notice text
  // was already delivered to this recipient and no new messages arrived, mark
  // the repeat notification passive (`shouldQuery: false, handbackPointer: true`).
  const isWaitingNoticeCandidate =
    (finalMessage === HANDBACK_WAITING_PLACEHOLDER || pointsAtStandingReport) &&
    waitingOnOwnWork &&
    lateMessageNote === '' &&
    maxTurnsReached === undefined;
  let repeatedWaitingRecipient: string | undefined;
  registry.update<LocalAgentTaskState>(taskId, task => {
    const canTrack = isWaitingNoticeCandidate && task.resuming !== true;
    if (canTrack && task.waitingNoticeText === finalMessage) {
      repeatedWaitingRecipient = task.waitingNoticeRecipient;
    }
    const nextRecipient = canTrack ? String(routeAgentId) : undefined;
    const nextText = canTrack ? finalMessage : undefined;
    if (task.waitingNoticeRecipient === nextRecipient && task.waitingNoticeText === nextText) {
      return task;
    }
    return {
      ...task,
      waitingNoticeRecipient: nextRecipient,
      waitingNoticeText: nextText,
    };
  });
  const effectiveHandbackRecipient = repeatedWaitingRecipient ?? handbackRecipient;
  const suppressRepeatWake =
    effectiveHandbackRecipient !== undefined &&
    String(routeAgentId) === String(mainThreadId) &&
    effectiveHandbackRecipient === String(routeAgentId);

  enqueuePendingNotification(
    {
      value: message,
      mode: 'task-notification',
      agentId: routeAgentId,
      priority: 'next',
      skipAttachments: true,
      taskId,
      ...(usage !== undefined ? { usage } : {}),
      ...(suppressRepeatWake ? { shouldQuery: false, handbackPointer: true } : {}),
      ...(String(routeAgentId) !== String(mainThreadId) ? { childCompletion: { handbackRecipient } } : {}),
      // densable vh/Fe: isMeta so shouldQuery:false skip-attachment path applies;
      // do not stamp uuid (vh requires uuid===undefined).
      isMeta: true,
    } as Parameters<typeof enqueuePendingNotification>[0],
    { turnAttribution: 'inherit' },
  );

  // densable Host contract: system task_notification bookend for Jp Tasks.
  // BRt XML still feeds the model via print.ts; dual-emit SDK so Hosts that
  // only subscribe to system events (or drain before ask()) still settle.
  // Once-gated in emitTaskTerminatedSdk (c7c) — print re-emit is a no-op.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { emitTaskTerminatedSdk } =
      require('../../utils/sdkEventQueue.js') as typeof import('../../utils/sdkEventQueue.js');
    emitTaskTerminatedSdk(taskId, status === 'killed' ? 'stopped' : status, {
      toolUseId,
      summary,
      outputFile: outputPath,
      usage: usage
        ? {
            total_tokens: usage.totalTokens,
            tool_uses: usage.toolUses,
            duration_ms: usage.durationMs,
          }
        : undefined,
    });
  } catch {
    // best-effort — never block agent completion on SDK bookend
  }

  // After child notif: last agent: child of a park-deferred parent → parent BRt.
  if (owner && ownerWasParked && !ownerRunning) {
    await fireDeferredParkedOwnerCompletion(owner, registry);
  }
}

/**
 * INTENTIONAL fortify for child-first hang (densable 2.1.211 also stuck):
 * Child BRt while parent still `running` → skip tB, notif on parent queue.
 * Parent DSu then Jeo keeps `agent:child` (queue hold) → park without BRt.
 * Zeo skips YC interactive → notifs stuck; parent never notified.
 *
 * After parent parks: force-rewire owner-routed notifs to main, Jeo-detach
 * notified/missing agent: children, then deferred parent BRt if no agent: left.
 * Live (running) children keep the parent parked.
 *
 * Do not "align to gold" by restoring YC-as-busy — that reintroduces hang.
 */
export async function resolveParkedOwnerAfterChildrenSettled(ownerId: string, registry: TaskRegistry): Promise<void> {
  const t = registry.get(ownerId);
  if (
    !(t && t.type === 'local_agent' && t.status === 'completed' && t.notified !== true && isParkedKeepaliveAgent(t))
  ) {
    return;
  }

  // Bypass densable Zeo YC guard — parked parent will never drain these.
  rewireOrphanedOwnerNotifications(ownerId, registry, { force: true });
  sweepStaleKeepaliveReasons(ownerId, registry);
  await fireDeferredParkedOwnerCompletion(ownerId, registry);
}

/**
 * INTENTIONAL fortify over densable BRt/YC hang: when a park-deferred parent
 * (`completed` + live `agent:` children, never notified) loses its last
 * agent: hold via child tB, rewire orphan notifs and fire the deferred
 * parent completion BRt so the panel does not stick until the next user turn.
 *
 * Safe under concurrent child notifies: parent notified gate is atomic inside
 * enqueueAgentNotification; remaining live agent: children keep the parent parked.
 * Keep this fork — gold YC-as-busy hangs permanently.
 */
async function fireDeferredParkedOwnerCompletion(ownerId: string, registry: TaskRegistry): Promise<void> {
  const t = registry.get(ownerId);
  if (!t || t.type !== 'local_agent') return;
  const agent = t as LocalAgentTaskState;
  const notified = agent.notified === true;
  const status = agent.status;
  const result = agent.result;
  const description = agent.description || 'agent';

  // Only park-deferred completion (Yqe if(Z) return without BRt).
  if (notified || status !== 'completed') {
    return;
  }
  // Still has other live agent: children → stay parked.
  if (hasLiveAgentKeepaliveChildren(ownerId, registry)) {
    return;
  }

  // KA may still hold non-agent reasons (bash:/monitor:); Zeo skips only while
  // YC interactive. After last agent: tB, empty-KA parents rewire; non-empty
  // still attempt BRt (notified gate) so user sees completion.
  rewireOrphanedOwnerNotifications(ownerId, registry);

  const finalMessage =
    result?.content
      ?.map(block => (block && typeof block.text === 'string' ? block.text : ''))
      .filter(Boolean)
      .join('\n') || undefined;
  const usage =
    result !== undefined
      ? {
          totalTokens: result.totalTokens ?? 0,
          toolUses: result.totalToolUseCount ?? 0,
          durationMs: result.totalDurationMs ?? 0,
        }
      : undefined;

  await enqueueAgentNotification({
    taskId: ownerId,
    description,
    status: 'completed',
    registry,
    finalMessage,
    usage,
  });
}

/**
 * LocalAgentTask - Handles background agent execution.
 *
 * Replaces the AsyncAgent implementation from src/tools/AgentTool/asyncAgentUtils.ts
 * with a unified Task interface.
 */
export const LocalAgentTask: Task = {
  name: 'LocalAgentTask',
  type: 'local_agent',

  // densable: async kill(e,t,r,n){XV(e,t,n)} — t=registry, n=killedBy
  async kill(taskId, registry, killedBy = 'user') {
    killAsyncAgent(taskId, registry, killedBy);
  },
};

/**
 * Official XV(taskId, registry, killedBy="user") portable.
 *
 * Kills **running** or **YC parked** (completed + keepaliveReasons) local_agent.
 *
 * Densable order:
 * 1. YC + quietlyParked → un-notify (so kill can re-surface via BRt)
 * 2. YC + notified → tB(owner, agent:id)
 * 3. YC + !notified → BRt(status killed, killedBy)
 * 4. running || YC → status killed, killedBy, notified ||= YC, clear self KA, QYi(park:false)
 *
 * Running path also detaches owner KA (local residual used by kill tests /
 * coordinator; densable relies on later Jeo for some running cases).
 *
 * No-op when terminal without park (failed/killed) or non-agent.
 */
export function killAsyncAgent(
  taskId: string,
  registry: TaskRegistry,
  killedBy: 'user' | 'parent' | 'system' = 'user',
  opts?: { lifecycleNotStarted?: boolean },
): void {
  // densable dSe — only arm stop-pending when this kill will actually proceed.
  // No-op (missing / already terminal non-parked) must not leave Fle blocked.
  const initial = registry.get(taskId);
  const willKill =
    !!initial && initial.type === 'local_agent' && (initial.status === 'running' || isParkedKeepaliveAgent(initial));
  if (willKill) {
    try {
      // The run registers the loop (T8e) and settles it when that run exits.
      // Registering here and settling before this function returns makes Fle
      // see a settled loop while the lifecycle is still unwinding.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { isAgentKillLoopSettled, markAgentStopPending } =
        require('../../utils/agentStopBag.js') as typeof import('../../utils/agentStopBag.js');
      if (!isAgentKillLoopSettled(taskId)) {
        markAgentStopPending(taskId);
      }
    } catch {
      // optional bag
    }
  }
  // densable: kill drops idle-window timer so okg cannot fire after XV clear KA
  clearIdleWindowTimer(taskId);

  // Official XV step 1: YC + quietlyParked → un-notify so kill can re-surface.
  // Also clear densable c7c gate so re-BRt can emit a new SDK bookend.
  const parkedQuiet = registry.get(taskId);
  if (
    parkedQuiet &&
    parkedQuiet.type === 'local_agent' &&
    isParkedKeepaliveAgent(parkedQuiet) &&
    (parkedQuiet as LocalAgentTaskState).quietlyParked === true
  ) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { clearTaskTerminatedSdkGate } =
        require('../../utils/sdkEventQueue.js') as typeof import('../../utils/sdkEventQueue.js');
      clearTaskTerminatedSdkGate(taskId);
    } catch {
      // optional
    }
    registry.update<LocalAgentTaskState>(taskId, t => ({
      ...t,
      notified: false,
      quietlyParked: false,
    }));
  }

  // Re-read after un-notify for densable steps 2–3 (tB vs BRt).
  let wasParked = false;
  let wasNotified = false;
  let preOwner: string | undefined;
  let preDescription = '';
  let preToolUseId: string | undefined;
  let preFinalMessage: string | undefined;
  let preUsage: { totalTokens: number; toolUses: number; durationMs: number } | undefined;
  const afterUnnotify = registry.get(taskId);
  if (afterUnnotify && afterUnnotify.type === 'local_agent' && isParkedKeepaliveAgent(afterUnnotify)) {
    const agent = afterUnnotify as LocalAgentTaskState;
    wasParked = true;
    wasNotified = agent.notified === true;
    preOwner = agent.ownerAgentId ?? agent.notificationTargetAgentId;
    preDescription = agent.description;
    preToolUseId = agent.toolUseId;
    const result = agent.result;
    if (result) {
      preFinalMessage = result.content.map(c => c.text).join('\n');
      preUsage = {
        totalTokens: result.totalTokens,
        toolUses: result.totalToolUseCount,
        durationMs: result.totalDurationMs,
      };
    }
  }

  // Densable: if (YC && notified) tB(owner, agent:id)
  if (wasParked && wasNotified) {
    removeKeepaliveReason(preOwner, agentKeepaliveReason(taskId), registry);
  }
  // Densable: if (YC && !notified) BRt({status:"killed", killedBy:r, ...})
  if (wasParked && !wasNotified) {
    void enqueueAgentNotification({
      taskId,
      description: preDescription,
      status: 'killed',
      killedBy,
      registry,
      finalMessage: preFinalMessage,
      usage: preUsage,
      toolUseId: preToolUseId,
      ownerAgentId: preOwner,
    }).catch(err => {
      logError(err);
    });
  }

  let killed = false;
  let owner: string | undefined;
  let wasCompletedStatus = false;
  let spawnedSubagentToNotify: LocalAgentTaskState['spawnedSubagent'];
  let abortControllerToAbort: AbortController | undefined;
  let unregisterCleanupFn: (() => void) | undefined;

  // Keep state updater pure — run abort/cleanup/spawnedSubagent side effects after update.
  registry.update<LocalAgentTaskState>(taskId, task => {
    const parked = isParkedKeepaliveAgent(task);
    if (task.status !== 'running' && !parked) {
      return task;
    }
    killed = true;
    owner = task.ownerAgentId ?? task.notificationTargetAgentId;
    wasCompletedStatus = task.status === 'completed';
    spawnedSubagentToNotify = task.spawnedSubagent;
    abortControllerToAbort = task.abortController;
    unregisterCleanupFn = task.unregisterCleanup;
    // Official XV: status killed + killedBy:r; notified = s.notified || YC(s).
    // densable XV does NOT clear Aye resuming — only S()/Sot/complete/fail do.
    // Clearing here races dual claim: stop mid-resume → resuming false → second
    // worker can claim the same agent id.
    return {
      ...task,
      status: 'killed',
      killedBy,
      endTime: Date.now(),
      notified: task.notified || parked,
      quietlyParked: false,
      keepaliveReasons: new Set(),
      evictAfter: computePanelEvictAfter(task, { park: false }),
      abortController: undefined,
      unregisterCleanup: undefined,
      selectedAgent: undefined,
    };
  });
  if (killed) {
    recordBackgroundHandoffAgentEnded(taskId);
    // densable zA still stamps spawnedSubagent.killed even with
    // lifecycleNotStarted (that flag only skips task_kill_missing_loop_entry).
    if (wasCompletedStatus) {
      spawnedSubagentToNotify?.cancelledAfterCompletion();
    } else {
      spawnedSubagentToNotify?.killed(killedBy);
    }
    try {
      abortControllerToAbort?.abort();
    } catch {
      /* ignore */
    }
    unregisterCleanupFn?.();
    registry.updateTranscript?.(taskId, tr =>
      tr.inProgressToolUseIDs.size === 0 ? tr : { ...tr, inProgressToolUseIDs: new Set<string>() },
    );
    clearDeferredAgentProgressRebuild(taskId, { prune: true });
    lastSubagentTokenFlushMsBySession.peek(getBootstrapSession())?.delete(taskId);
    clearAgentPermissionWaitsForAgent(taskId);
    resetImageRereadState(taskId);
    // Running kill: detach owner KA (local residual; densable pre-steps only
    // cover YC). Parked paths already handled tB/BRt above — avoid double tB.
    if (!wasParked) {
      removeKeepaliveReason(owner, agentKeepaliveReason(taskId), registry);
    }
    // Official XV: if (i) Zeo(e,t), zS(e)
    rewireOrphanedOwnerNotifications(taskId, registry);
    evictAgentTaskOutputIfPersistent(taskId);
    try {
      /* eslint-disable @typescript-eslint/no-require-imports */
      const { leftoverIhrEvict } =
        require('../../utils/collapseReadSearch.js') as typeof import('../../utils/collapseReadSearch.js');
      /* eslint-enable @typescript-eslint/no-require-imports */
      leftoverIhrEvict(taskId);
    } catch {
      // isolation — optional
    }
    // densable lx after zA not_taken — notified, quietlyParked false.
    // Gold does not delete the registry row (ze is concurrency slot, not GC).
    if (opts?.lifecycleNotStarted && !wasParked) {
      registry.update<LocalAgentTaskState>(taskId, task => {
        if (task.notified && task.quietlyParked !== true) return task;
        return { ...task, notified: true, quietlyParked: false };
      });
    }
  }
}

/**
 * Official densable kSu: kill YC parked agents first, then running.
 * Used by ESC cancellation / chat:killAgents coordinator paths.
 */
export function killAllRunningAgentTasks(
  tasks: Record<string, TaskState>,
  registry: TaskRegistry,
  killedBy: 'user' | 'parent' | 'system' = 'user',
): void {
  // Official 2.1.354 (#44): clear any pending subagent launch queue BEFORE
  // killing running agents so releasing their concurrency slots never
  // immediately launches the next queued batch after Ctrl+X Ctrl+K.
  try {
    const { clearPendingSubagentQueue } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../utils/sessionSpawnCaps.js') as typeof import('../../utils/sessionSpawnCaps.js');
    clearPendingSubagentQueue('All agents were stopped');
  } catch {
    // Best-effort in isolated unit test harnesses
  }
  for (const [taskId, task] of Object.entries(tasks)) {
    if (task.type === 'local_agent' && isParkedKeepaliveAgent(task)) {
      killAsyncAgent(taskId, registry, killedBy);
    }
  }
  for (const [taskId, task] of Object.entries(tasks)) {
    if (task.type === 'local_agent' && task.status === 'running') {
      killAsyncAgent(taskId, registry, killedBy);
    }
  }
}

/**
 * Official Kle: mark notified without enqueueing a notification.
 * If already notified and NOT quietlyParked → no-op.
 * Otherwise set notified:true, quietlyParked:false.
 */
export function markAgentsNotified(taskId: string, setAppState: SetAppState): void {
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => {
    if (task.notified && task.quietlyParked !== true) {
      return task;
    }
    return {
      ...task,
      notified: true,
      quietlyParked: false,
    };
  });
}

/**
 * Official 2.1.326 #243: When more than 20 subagents are running, throttle
 * token-count-only progress updates to once every 5 seconds for background
 * agents whose transcript isn't currently open.
 */
export const SUBAGENT_TOKEN_THROTTLE_RUNNING_THRESHOLD = 20;
export const SUBAGENT_TOKEN_THROTTLE_INTERVAL_MS = 5_000;

const lastSubagentTokenFlushMsBySession = new RootSessionSlot<Map<string, number>>(() => new Map<string, number>());

function getLastSubagentTokenFlushMs(): Map<string, number> {
  return lastSubagentTokenFlushMsBySession.of(getBootstrapSession());
}

export function resetSubagentTokenThrottleState(): void {
  lastSubagentTokenFlushMsBySession.peek(getBootstrapSession())?.clear();
}

export function shouldThrottleSubagentTokenUpdate(options: {
  taskId: string;
  runningSubagentCount: number;
  viewingAgentTaskId?: string;
  tokenOnlyChange: boolean;
  nowMs?: number;
}): boolean {
  if (!options.tokenOnlyChange) return false;
  if (options.runningSubagentCount <= SUBAGENT_TOKEN_THROTTLE_RUNNING_THRESHOLD) return false;
  if (options.viewingAgentTaskId === options.taskId) return false;
  const now = options.nowMs ?? monotonicNowMs();
  const flushMs = getLastSubagentTokenFlushMs();
  const last = flushMs.get(options.taskId);
  if (last !== undefined && now - last < SUBAGENT_TOKEN_THROTTLE_INTERVAL_MS) {
    return true;
  }
  flushMs.set(options.taskId, now);
  if (flushMs.size > 256) {
    const staleCutoff = now - SUBAGENT_TOKEN_THROTTLE_INTERVAL_MS * 2;
    for (const [id, ts] of flushMs) {
      if (ts < staleCutoff) {
        flushMs.delete(id);
      }
    }
  }
  return false;
}

/**
 * Official 2.1.326 #107 (@303483211): Notify the main conversation when a
 * background subagent originally owned by main is resumed/messaged by another
 * subagent, so main knows which agent it now reports to instead of waiting in
 * silence.
 */
export function formatSubagentTakeoverNotice(description: string, newOwnerLabel: string): string {
  return `Agent "${description}", which was waiting on its own background work, was resumed by another agent (${newOwnerLabel}) and now reports to that agent. Do not treat its work as cancelled or relaunch it, and do not count on a notification from it here, even after messaging it.`;
}

export function enqueueMainAgentTakeoverNotice(options: {
  taskId: string;
  description: string;
  newOwnerLabel: string;
}): string {
  const summary = formatSubagentTakeoverNotice(options.description, options.newOwnerLabel);
  const xml = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${escapeXml(options.taskId)}</${TASK_ID_TAG}>
<${STATUS_TAG}>running</${STATUS_TAG}>
<${SUMMARY_TAG}>${escapeXml(summary)}</${SUMMARY_TAG}>
</${TASK_NOTIFICATION_TAG}>`;
  enqueuePendingNotification(
    {
      value: xml,
      mode: 'task-notification',
      priority: 'next',
      skipAttachments: true,
      taskId: options.taskId,
    },
    { turnAttribution: 'inherit' },
  );
  return xml;
}

/**
 * Update progress for an agent task.
 * Preserves the existing summary field so that background summarization
 * results are not clobbered by progress updates from assistant messages.
 */
export function updateAgentProgress(taskId: string, progress: AgentProgress, setAppState: SetAppState): void {
  setAppState(prev => {
    const task = prev.tasks[taskId] as LocalAgentTaskState | undefined;
    if (!task || task.status !== 'running') {
      return prev;
    }

    const existingSummary = task.progress?.summary;
    // Never regress live footer tokens: a rebuild that still sees pre-message_delta
    // zeros (or a stale sibling snapshot) must not wipe a higher count already shown.
    const tokenCount = Math.max(progress.tokenCount ?? 0, task.progress?.tokenCount ?? 0);
    const toolUseCount = Math.max(progress.toolUseCount ?? 0, task.progress?.toolUseCount ?? 0);
    const next: AgentProgress = {
      ...progress,
      tokenCount,
      toolUseCount,
      ...(existingSummary !== undefined ? { summary: existingSummary } : {}),
    };
    const tokenChanged = task.progress?.tokenCount !== next.tokenCount;
    const nonTokenChanged =
      task.progress?.toolUseCount !== next.toolUseCount ||
      task.progress?.summary !== next.summary ||
      task.progress?.lastActivity !== next.lastActivity;
    if (!tokenChanged && !nonTokenChanged) {
      return prev;
    }
    if (tokenChanged && !nonTokenChanged) {
      let runningSubagentCount = 0;
      for (const t of Object.values(prev.tasks)) {
        if (t.status === 'running' && (t.type === 'local_agent' || t.type === 'in_process_teammate')) {
          runningSubagentCount++;
        }
      }
      if (
        shouldThrottleSubagentTokenUpdate({
          taskId,
          runningSubagentCount,
          viewingAgentTaskId: prev.viewingAgentTaskId,
          tokenOnlyChange: true,
        })
      ) {
        return prev;
      }
    } else if (tokenChanged) {
      getLastSubagentTokenFlushMs().set(taskId, monotonicNowMs());
    }
    return {
      ...prev,
      tasks: {
        ...prev.tasks,
        [taskId]: {
          ...task,
          progress: next,
        },
      },
    };
  });
}

/**
 * Update the background summary for an agent task.
 * Called by the periodic summarization service to store a 1-2 sentence progress summary.
 */
export function updateAgentSummary(taskId: string, summary: string, setAppState: SetAppState): void {
  let captured: {
    tokenCount: number;
    toolUseCount: number;
    startTime: number;
    toolUseId: string | undefined;
  } | null = null;

  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => {
    if (task.status !== 'running') {
      return task;
    }

    captured = {
      tokenCount: task.progress?.tokenCount ?? 0,
      toolUseCount: task.progress?.toolUseCount ?? 0,
      startTime: task.startTime,
      toolUseId: task.toolUseId,
    };

    return {
      ...task,
      progress: {
        ...task.progress,
        toolUseCount: task.progress?.toolUseCount ?? 0,
        tokenCount: task.progress?.tokenCount ?? 0,
        summary,
      },
    };
  });

  // Emit summary to SDK consumers (e.g. VS Code subagent panel). No-op in TUI.
  // Gate on the SDK option so coordinator-mode sessions without the flag don't
  // leak summary events to consumers who didn't opt in.
  if (captured && getSdkAgentProgressSummariesEnabled()) {
    const { tokenCount, toolUseCount, startTime, toolUseId } = captured;
    emitTaskProgress({
      taskId,
      toolUseId,
      description: summary,
      startTime,
      totalTokens: tokenCount,
      toolUses: toolUseCount,
      summary,
    });
  }
}

/**
 * Official Zeo(ownerId, registry): when an agent leaves without remaining YC
 * park (or is killed), rewire undrained `task-notification` queue entries that
 * target this agent as owner onto main-thread AL.
 *
 * densable re-cf with agentId:mi() (main-thread AL).
 * Guard: if owner is still YC parked in an interactive session, skip —
 * unless `force` (local child-first park fortification).
 */
export function rewireOrphanedOwnerNotifications(
  ownerTaskId: string,
  registry: TaskRegistry,
  opts?: { force?: boolean },
): void {
  const ownerTask = registry.get(ownerTaskId);
  // Official: if (Wl(r)&&YC(r)&&!pn()) return
  if (!opts?.force) {
    if (
      ownerTask &&
      ownerTask.type === 'local_agent' &&
      isParkedKeepaliveAgent(ownerTask) &&
      allowsParkedSubagentKeepalive()
    ) {
      return;
    }
  }

  // densable h7n/Zeo (2.1.327 #425): re-enqueue orphaned owner-routed
  // task-notifications onto main, including when the child task was already
  // evicted (`childCompletion !== undefined && owner?.status !== 'killed'`).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getMainThreadAgentId } = require('../../bootstrap/state.js') as typeof import('../../bootstrap/state.js');
  const mainId = getMainThreadAgentId();
  type ChildCompletionCommand = {
    childCompletion?: { handbackRecipient?: string; isCopied?: boolean };
    userStopNotice?: boolean;
    userResumeNotice?: boolean;
  };
  const ownerStillRunning = isLocalAgentTask(ownerTask) && ownerTask.status === 'running';
  const dequeued = dequeueAllMatching(cmd => {
    const ext = cmd as typeof cmd & ChildCompletionCommand;
    if (cmd.mode !== 'task-notification') return false;
    if (cmd.agentId !== ownerTaskId) return false;
    if (ext.userStopNotice === true) return false;
    if (ext.childCompletion?.isCopied === true) return false;
    const child = cmd.taskId ? registry.get(cmd.taskId) : undefined;
    if (child === undefined) {
      return ext.childCompletion !== undefined && ownerTask?.status !== 'killed';
    }
    const childOwner =
      child.type === 'local_agent'
        ? ((child as LocalAgentTaskState).ownerAgentId ?? (child as LocalAgentTaskState).notificationTargetAgentId)
        : child.type === 'local_workflow'
          ? ((child as { ownerAgentId?: string; agentId?: string }).ownerAgentId ??
            (child as { agentId?: string }).agentId)
          : undefined;
    return childOwner === ownerTaskId;
  });
  for (const cmd of dequeued) {
    const ext = cmd as typeof cmd & ChildCompletionCommand;
    const handbackRecipient = ext.childCompletion?.handbackRecipient;
    if (handbackRecipient === ownerTaskId && ownerStillRunning) {
      continue;
    }
    const suppressWake = handbackRecipient !== undefined && handbackRecipient === String(mainId);
    const isUserResumeNotice = ext.userResumeNotice === true && cmd.taskId !== undefined;
    enqueuePendingNotification({
      ...cmd,
      agentId: mainId,
      ...(isUserResumeNotice ? { passive: true } : {}),
      ...(suppressWake ? { shouldQuery: false, handbackPointer: true } : {}),
    } as Parameters<typeof enqueuePendingNotification>[0]);
  }
}

/**
 * densable XYi — per-agent idle-window timer map (okg after CSu).
 * Scoped per root session via RootSessionSlot so concurrent hosts/sessions don't collide.
 */
const idleWindowTimersBySession = new RootSessionSlot<Map<string, ReturnType<typeof setTimeout>>>(
  () => new Map<string, ReturnType<typeof setTimeout>>(),
);

function getIdleWindowTimers(): Map<string, ReturnType<typeof setTimeout>> {
  return idleWindowTimersBySession.of(getBootstrapSession());
}

/** Test/cleanup: clear all idle-window timers (densable XYi). */
export function clearAllIdleWindowTimersForTests(): void {
  const timers = idleWindowTimersBySession.peek(getBootstrapSession());
  if (!timers) return;
  for (const timer of timers.values()) {
    clearTimeout(timer);
  }
  timers.clear();
}

/** densable: clear XYi entry for one agent (kill/fail/re-arm). */
export function clearIdleWindowTimer(taskId: string): void {
  const timers = idleWindowTimersBySession.peek(getBootstrapSession());
  const existing = timers?.get(taskId);
  if (existing !== undefined) {
    clearTimeout(existing);
    timers?.delete(taskId);
  }
}

/**
 * densable okg(taskId, registry):
 * 1. XYi.delete + tB(self, bot)
 * 2. if completed && KA empty: zS + Zeo; if notified && no pending owner notif for
 *    this taskId → tB(owner, agent:id)
 *
 * Gold DSu uses `a=!1` so complete never arms this path; helpers remain for
 * fidelity / manual armIdleWindowTimer (tests, future densable revival).
 */
export function expireIdleWindowKeepalive(
  taskId: string,
  setAppState: SetAppState,
  getAppState?: () => AppState,
): void {
  idleWindowTimersBySession.peek(getBootstrapSession())?.delete(taskId);
  const bot = idleWindowKeepaliveReason();
  const registry = xm(setAppState, getAppState);
  if (registry) {
    removeKeepaliveReason(taskId, bot, registry);
  }

  let status: string | undefined;
  let notified = false;
  let ownerId: string | undefined;
  let remainingSize = 0;
  setAppState(prev => {
    const t = prev.tasks?.[taskId];
    if (t && t.type === 'local_agent') {
      const agent = t as LocalAgentTaskState;
      status = agent.status;
      notified = agent.notified === true;
      ownerId = agent.ownerAgentId ?? agent.notificationTargetAgentId;
      remainingSize = agent.keepaliveReasons?.size ?? 0;
    }
    return prev;
  });

  // densable: if (Wl(r)&&r.status==="completed"&&Wge(r).size===0)
  if (status !== 'completed' || remainingSize !== 0) {
    return;
  }

  // densable okg: zS(e), Zeo(e,t)
  if (registry) {
    rewireOrphanedOwnerNotifications(taskId, registry);
  }

  if (!notified) {
    return;
  }

  // if notified: only tB owner when no pending task-notification for this
  // taskId still targeting the owner (densable Hte scan).
  let hasPendingOwnerNotif = false;
  if (ownerId) {
    for (const cmd of getCommandQueue()) {
      if (cmd.mode === 'task-notification' && cmd.agentId === ownerId && cmd.taskId === taskId) {
        hasPendingOwnerNotif = true;
        break;
      }
    }
  }
  if (!hasPendingOwnerNotif) {
    const ownerRegistry = xm(setAppState, getAppState);
    if (ownerRegistry) {
      removeKeepaliveReason(ownerId, agentKeepaliveReason(taskId), ownerRegistry);
    }
  }
}

/**
 * densable DSu arm: if (o&&a) clearTimeout + setTimeout(okg, CSu).
 * Gold a=!1 → complete never calls this; exported for okg fidelity/tests.
 */
export function armIdleWindowTimer(
  taskId: string,
  setAppState: SetAppState,
  getAppState?: () => AppState,
  opts?: {
    idleWindowMs?: number;
    heartbeatMs?: number;
    nowMonotonic?: () => number;
    nowWall?: () => number;
  },
): void {
  clearIdleWindowTimer(taskId);
  const timers = getIdleWindowTimers();
  const rootSessionRef = new WeakRef(getBootstrapSession().root);
  const idleWindowMs = opts?.idleWindowMs ?? IDLE_WINDOW_MS;
  const heartbeatMs = opts?.heartbeatMs ?? Math.min(15_000, idleWindowMs);
  // Official 2.1.345 (#340): poll on a short heartbeat with maxTickJumpMs = heartbeatMs * 2
  // so Windows QPC sleep jumps do not expire the idle window immediately on wake.
  const tracker = createSleepAwareElapsedTracker({
    maxTickJumpMs: heartbeatMs * 2,
    nowMonotonic: opts?.nowMonotonic,
    nowWall: opts?.nowWall,
  });
  const schedule = (delayMs: number) => {
    const timer = setTimeout(() => {
      if (timers.get(taskId) !== timer) return;
      const session = rootSessionRef.deref();
      if (!session) {
        timers.delete(taskId);
        return;
      }
      const activeElapsed = tracker.elapsedMs();
      if (activeElapsed < idleWindowMs) {
        schedule(Math.min(heartbeatMs, Math.max(100, idleWindowMs - activeElapsed)));
        return;
      }
      timers.delete(taskId);
      runWithSession(session, () => expireIdleWindowKeepalive(taskId, setAppState, getAppState));
    }, delayMs);
    // densable: u.unref?.()
    timer.unref?.();
    timers.set(taskId, timer);
  };
  schedule(heartbeatMs);
}

/**
 * Complete an agent task with result (densable DSu body).
 *
 * Gold DSu takes Xm `taskRegistry` (not optional getAppState). densable Yqe:
 * `Jeo → Z=JXt → Cns(suppress:Z) → DSu → if(Z) park`. DSu itself has **no** Jeo.
 * Callers that already swept (lifecycle / mid-bg) pass `skipJeo: true` so
 * park/suppress share that single pre-DSu Z. Standalone callers leave default:
 * Jeo here once before DSu (same net as Yqe when they don't pre-sweep).
 *
 * densable DSu `a=!1` (2.1.211): do **not** stamp flag:idle-window / arm okg.
 * u = keepaliveReasons (unchanged); QYi(park:true); Zeo when !YC interactive.
 * No owner tB (BRt does conditional tB).
 */
export function completeAgentTask(result: AgentToolResult, registry: TaskRegistry, opts?: { skipJeo?: boolean }): void {
  const taskId = result.agentId;
  // densable Jeo before DSu — skip when caller already ran Jeo for the same Z.
  if (!opts?.skipJeo) {
    sweepStaleKeepaliveReasons(taskId, registry);
  }

  let completed = false;
  let parkedInteractive = false;
  // densable DSu: a=!1 — never arm bot/okg on complete (dead branch in gold)
  const a = false;
  // densable DSu: s = (d.pendingMessages?.length ?? 0) > 0 → Weo.emit after update
  let hasPendingMessages = false;
  let unregisterCleanupFn: (() => void) | undefined;
  let spawnedSubagentToComplete: LocalAgentTaskState['spawnedSubagent'];
  registry.update<LocalAgentTaskState>(taskId, task => {
    if (task.status !== 'running') {
      return task;
    }

    unregisterCleanupFn = task.unregisterCleanup;
    spawnedSubagentToComplete = task.spawnedSubagent;
    completed = true;
    hasPendingMessages = (task.pendingMessages?.length ?? 0) > 0;

    // Footer reads progress.tokenCount even after completion. Sync from the
    // finalized result so a late usage mutation (or rebuild miss) doesn't leave
    // completed agents stuck at "↓ 0 tokens".
    const prevProgress = task.progress;
    const tokenCount = Math.max(result.totalTokens ?? 0, prevProgress?.tokenCount ?? 0);
    const toolUseCount = Math.max(result.totalToolUseCount ?? 0, prevProgress?.toolUseCount ?? 0);

    // densable DSu: a=!1 → u = c.keepaliveReasons (no bot stamp).
    // Gold `l` (hasNonIdleWindowKeepalive) only gates dead `o&&a&&!l` telemetry.
    const prevReasons = task.keepaliveReasons ?? new Set<string>();
    const nextKeepalive = a ? new Set(prevReasons).add(IDLE_WINDOW_KEEPALIVE_REASON) : new Set(prevReasons);
    const completedCandidate = {
      ...task,
      status: 'completed' as const,
      keepaliveReasons: nextKeepalive,
    };
    const evictAfter = isChatEngagedAgent(completedCandidate)
      ? undefined
      : computePanelEvictAfter({ retain: task.retain, keepaliveReasons: nextKeepalive }, { park: true });

    const parkedForKeepalive = isParkedKeepaliveAgent(completedCandidate) && allowsParkedSubagentKeepalive();
    let sharedBackgroundWaitFirstIdle = task.backgroundWaitFirstIdle;
    if (parkedForKeepalive) {
      const parentTask = task.parentAgentId ? registry.get(task.parentAgentId) : undefined;
      const inheritedFirstIdle =
        isLocalAgentTask(parentTask) && parentTask.backgroundWaitFirstIdle != null
          ? parentTask.backgroundWaitFirstIdle
          : (task.backgroundWaitFirstIdle ?? null);
      sharedBackgroundWaitFirstIdle = advanceSharedPrintBgWaitFirstIdle({
        firstIdleAt: inheritedFirstIdle,
        hasRunningBgTasks: true,
        now: Date.now(),
      });
    }

    const next = {
      ...task,
      status: 'completed' as const,
      // densable: terminal clears in-flight resume CAS flag
      resuming: false,
      adoptResumePending: false,
      result,
      // Official 2.1.331 `rEi` (@321372600): do NOT wipe messages/transcripts on
      // completion — transcript stays viewable while retained or during panel grace
      // and is freed by evictTerminalTask / applyTaskOffsetsAndEvictions / remove / /clear.
      progress: {
        toolUseCount,
        tokenCount,
        lastActivity: prevProgress?.lastActivity,
        recentActivities: prevProgress?.recentActivities,
        summary: prevProgress?.summary,
      },
      endTime: Date.now(),
      keepaliveReasons: nextKeepalive,
      ...(sharedBackgroundWaitFirstIdle !== undefined
        ? { backgroundWaitFirstIdle: sharedBackgroundWaitFirstIdle }
        : {}),
      // densable QYi(park:true): non-empty KA or chatEngaged → no grace; empty → panel grace
      evictAfter,
      abortController: undefined,
      unregisterCleanup: undefined,
      selectedAgent: undefined,
    };
    // Official: i = YC(d) && (!pn() || shouldSubagentWaitForOwnSubagents) — skip Zeo when parked
    parkedInteractive = isParkedKeepaliveAgent(next) && allowsParkedSubagentKeepalive();
    return next;
  });
  if (completed) {
    unregisterCleanupFn?.();
    spawnedSubagentToComplete?.completed();
    registry.updateTranscript?.(taskId, tr =>
      tr.inProgressToolUseIDs.size === 0 ? tr : { ...tr, inProgressToolUseIDs: new Set<string>() },
    );
    clearDeferredAgentProgressRebuild(taskId, { prune: true });
    lastSubagentTokenFlushMsBySession.peek(getBootstrapSession())?.delete(taskId);
    clearAgentPermissionWaitsForAgent(taskId);
    resetImageRereadState(taskId);
    evictAgentTaskOutputIfPersistent(taskId);
    // Official DSu: if (o && !i) ... Zeo(n,t) — registry required, never skip.
    if (!parkedInteractive) {
      rewireOrphanedOwnerNotifications(taskId, registry);
    } else {
      // Local fortification (not densable): child-first hang — children that
      // notified while we were still running left agent: holds + owner-queue
      // notifs. densable defers until resume; we settle notified children now.
      void resolveParkedOwnerAfterChildrenSettled(taskId, registry).catch(err => {
        logError(err);
      });
    }
    // densable: if (o&&a) arm okg — gold a=!1 never enters (dead; keep for body parity)
    // densable: if (o&&s) Weo.emit(n) — stranded pending drain/resume (luf→Aye)
    if (hasPendingMessages) {
      strandedAgentResume.emit(taskId);
    }
    recordBackgroundHandoffAgentEnded(taskId);
  }
  // Notification + densable BRt owner tB: AgentTool via enqueueAgentNotification
}

/**
 * Fail an agent task with error.
 * densable eto: QYi(park:false); always Zeo; owner tB deferred to BRt.
 * Gold eto takes Xm `taskRegistry` — never skip Zeo when omitted getAppState.
 */
export function failAgentTask(taskId: string, error: string, registry: TaskRegistry): void {
  // densable eto: no idle-window arm; clear any prior timer defensively
  clearIdleWindowTimer(taskId);
  let failed = false;
  let unregisterCleanupFn: (() => void) | undefined;
  let spawnedSubagentToFail: LocalAgentTaskState['spawnedSubagent'];
  registry.update<LocalAgentTaskState>(taskId, task => {
    if (task.status !== 'running') {
      return task;
    }
    // clear Aye CAS if fail races mid-resume

    unregisterCleanupFn = task.unregisterCleanup;
    spawnedSubagentToFail = task.spawnedSubagent;
    failed = true;

    return {
      ...task,
      status: 'failed',
      resuming: false,
      adoptResumePending: false,
      error,
      // Official 2.1.331 `Qds` (@321374350): do NOT wipe messages/transcripts on
      // failure — transcript stays viewable until evicted or cleared.
      endTime: Date.now(),
      // densable eto: leave keepaliveReasons as-is (no bot arm on fail path)
      evictAfter: computePanelEvictAfter(task, { park: false }),
      abortController: undefined,
      unregisterCleanup: undefined,
      selectedAgent: undefined,
    };
  });
  if (failed) {
    recordBackgroundHandoffAgentEnded(taskId);
    unregisterCleanupFn?.();
    spawnedSubagentToFail?.failed();
    registry.updateTranscript?.(taskId, tr =>
      tr.inProgressToolUseIDs.size === 0 ? tr : { ...tr, inProgressToolUseIDs: new Set<string>() },
    );
    clearDeferredAgentProgressRebuild(taskId, { prune: true });
    lastSubagentTokenFlushMsBySession.peek(getBootstrapSession())?.delete(taskId);
    clearAgentPermissionWaitsForAgent(taskId);
    resetImageRereadState(taskId);
    evictAgentTaskOutputIfPersistent(taskId);
    // Official eto: always Zeo after fail (no YC park)
    rewireOrphanedOwnerNotifications(taskId, registry);
  }
  // Notification + densable BRt owner tB: AgentTool via enqueueAgentNotification
}

/**
 * Register an agent task.
 * Called by AgentTool to create a new background agent.
 *
 * @param parentAbortController - Optional parent abort controller. If provided,
 *   the agent's abort controller will be a child that auto-aborts when parent aborts.
 *   This ensures subagents are aborted when their parent (e.g., in-process teammate) aborts.
 */
export function registerAsyncAgent({
  agentId,
  description,
  prompt,
  promptIsNotice,
  backgroundWaitFirstIdle,
  selectedAgent,
  setAppState,
  parentAbortController,
  toolUseId,
  activeTaskExecutionContext,
  notificationTargetAgentId,
  ownerAgentId,
  parentAgentId,
  spawnDepth,
  isObserver,
  forkedSkillName,
  model,
  attachOwnerKeepalive = true,
  cwd,
  spawnedSubagent,
  webFetchSavedFiles,
  outputFileReadable,
  getAppState,
}: {
  agentId: string;
  description: string;
  prompt: string;
  promptIsNotice?: boolean;
  backgroundWaitFirstIdle?: number | null;
  selectedAgent: AgentDefinition;
  setAppState: SetAppState;
  parentAbortController?: AbortController;
  toolUseId?: string;
  activeTaskExecutionContext?: ActiveTaskExecutionContext;
  notificationTargetAgentId?: AgentId;
  /** Official ownerAgentId for Gge `agent:${id}` (defaults to notification target). */
  ownerAgentId?: string;
  parentAgentId?: string;
  spawnDepth?: number;
  /** Official Sot isObserver — observer-activity spawns. */
  isObserver?: boolean;
  /** densable 2.1.218 wvo forkedSkillName for live-duplicate dedupe. */
  forkedSkillName?: string;
  model?: string;
  /**
   * densable: Gge is call-site only (nested spawn `if(!pn())Gge`), not inside Sot.
   * Resume Aye / observer Sot stamp ownerAgentId:mi() without Gge.
   * Default true for AgentTool nested async; resume/observer pass false.
   */
  attachOwnerKeepalive?: boolean;
  cwd?: string;
  spawnedSubagent?: SpawnedSubagentHandle;
  webFetchSavedFiles?: WebFetchSavedFiles;
  outputFileReadable?: boolean;
  getAppState?: () => AppState;
}): LocalAgentTaskState {
  initAgentTaskOutput(agentId);

  // Create abort controller - if parent provided, create child that auto-aborts with parent
  const abortController = parentAbortController
    ? createChildAbortController(parentAbortController)
    : createAbortController();

  const resolvedOwner = ownerAgentId ?? notificationTargetAgentId;
  let inheritedFirstIdle = backgroundWaitFirstIdle;
  if (inheritedFirstIdle === undefined && getAppState) {
    const parentCandidateId = parentAgentId ?? resolvedOwner;
    const parentCandidate = parentCandidateId ? getAppState().tasks?.[parentCandidateId] : undefined;
    if (isLocalAgentTask(parentCandidate) && parentCandidate.backgroundWaitFirstIdle != null) {
      inheritedFirstIdle = parentCandidate.backgroundWaitFirstIdle;
    }
  }

  const taskState: LocalAgentTaskState = {
    ...createTaskStateBase(agentId, 'local_agent', description, toolUseId),
    type: 'local_agent',
    status: 'running',
    agentId,
    prompt,
    ...(promptIsNotice === true ? { promptIsNotice: true } : {}),
    ...(inheritedFirstIdle !== undefined ? { backgroundWaitFirstIdle: inheritedFirstIdle } : {}),
    selectedAgent,
    agentType: selectedAgent.agentType ?? 'general-purpose',
    isBuiltInAgent: isBuiltInAgent(selectedAgent),
    // densable Sot: always stamp effort/model (gold `effort:w.effort` / `model:b`)
    effort: selectedAgent.effort,
    model,
    spawnedSubagent,
    ...(webFetchSavedFiles !== undefined ? { webFetchSavedFiles } : {}),
    // densable `!ve` — only explicit false stamps unreadable. Omit/undefined
    // (resume / observer / forked-skill) must not invent outputFileUnreadable.
    ...(outputFileReadable === false ? { outputFileUnreadable: true } : {}),
    activeTaskExecutionContext,
    notificationTargetAgentId,
    ownerAgentId: resolvedOwner,
    parentAgentId,
    spawnDepth,
    abortController,
    retrieved: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    isBackgrounded: true, // registerAsyncAgent immediately backgrounds
    pendingMessages: [],
    isIdle: false, // densable Sot isIdle:!1
    keepaliveReasons: new Set(),
    // densable Sot replaces Aye resuming CAS with status:running
    resuming: false,
    adoptResumePending: false,
    retain: false,
    diskLoaded: false,
    ...(isObserver === true ? { isObserver: true } : {}),
    ...(forkedSkillName !== undefined ? { forkedSkillName } : {}),
    // Gold bJ/Sot does not early-stamp handback fields — densable bGo updates
    // LocalAgentTaskState later from runAgent after Ut arming.
    ...(cwd !== undefined ? { cwd } : {}),
  };

  // Register cleanup handler (capture session ALS so shutdown kills against the owning host)
  const capturedSession = getBootstrapSession();
  const unregisterCleanup = registerCleanup(async () => {
    runWithSession(capturedSession, () => {
      const ka = xm(setAppState, getAppState);
      if (ka) killAsyncAgent(agentId, ka, 'user');
    });
  });

  taskState.unregisterCleanup = unregisterCleanup;

  // Register task in AppState
  registerTask(taskState, setAppState);
  // densable $Ve — post-register worker checkin (bJ-only; non-main-session running).
  // AppState.tasks hosts gold taskRegistry.all().
  noteWorkerCheckin(taskState, {
    all: () => {
      let tasks: AppState['tasks'] = {};
      setAppState(prev => {
        tasks = prev.tasks ?? {};
        return prev;
      });
      return tasks;
    },
  });

  // densable nested spawn: if (!pn() || shouldSubagentWaitForOwnSubagents) Gge(Re, `agent:${st}`, registry)
  // Resume/observer stamp owner without Gge (attachOwnerKeepalive:false).
  if (attachOwnerKeepalive && resolvedOwner && allowsParkedSubagentKeepalive()) {
    const registry = xm(setAppState, getAppState);
    if (registry) {
      addKeepaliveReason(resolvedOwner, agentKeepaliveReason(agentId), registry);
    }
  }

  return taskState;
}

// Map of taskId -> resolve function for background signals (per root session)
// When backgroundAgentTask is called, it resolves the corresponding promise
const backgroundSignalResolversBySession = new RootSessionSlot<Map<string, () => void>>(
  () => new Map<string, () => void>(),
);

function getBackgroundSignalResolvers(): Map<string, () => void> {
  return backgroundSignalResolversBySession.of(getBootstrapSession());
}

/**
 * Register a foreground agent task that could be backgrounded later.
 * Called when an agent has been running long enough to show the BackgroundHint.
 * @returns object with taskId and backgroundSignal promise
 */
export function registerAgentForeground({
  agentId,
  description,
  prompt,
  promptIsNotice,
  backgroundWaitFirstIdle,
  selectedAgent,
  setAppState,
  autoBackgroundMs,
  toolUseId,
  notificationTargetAgentId,
  ownerAgentId,
  parentAgentId,
  spawnDepth,
  cwd,
  spawnedSubagent,
  webFetchSavedFiles,
  outputFileReadable,
  model,
  getAppState,
}: {
  agentId: string;
  description: string;
  prompt: string;
  promptIsNotice?: boolean;
  backgroundWaitFirstIdle?: number | null;
  selectedAgent: AgentDefinition;
  setAppState: SetAppState;
  autoBackgroundMs?: number;
  toolUseId?: string;
  notificationTargetAgentId?: AgentId;
  /**
   * densable OSu ownerAgentId — stamped at foreground register so mid-bg
   * Gge + later BRt tB can resolve the panel owner. OSu does NOT Gge here;
   * mid-bg / async_launched path does.
   */
  ownerAgentId?: string;
  parentAgentId?: string;
  spawnDepth?: number;
  cwd?: string;
  spawnedSubagent?: SpawnedSubagentHandle;
  webFetchSavedFiles?: WebFetchSavedFiles;
  outputFileReadable?: boolean;
  model?: string;
  getAppState?: () => AppState;
}): {
  taskId: string;
  backgroundSignal: Promise<void>;
  cancelAutoBackground?: () => void;
  outputFile?: string;
  abortController: AbortController;
} {
  initAgentTaskOutput(agentId);

  const abortController = createAbortController();
  const capturedSession = getBootstrapSession();

  const taskBase = createTaskStateBase(agentId, 'local_agent', description, toolUseId);

  const unregisterCleanup = registerCleanup(async () => {
    runWithSession(capturedSession, () => {
      const ka = xm(setAppState, getAppState);
      if (ka) killAsyncAgent(agentId, ka, 'user');
    });
  });

  // densable OSu: ownerAgentId:t at register (no Gge until mid-bg).
  const resolvedOwner = ownerAgentId ?? notificationTargetAgentId;
  let inheritedFirstIdle = backgroundWaitFirstIdle;
  if (inheritedFirstIdle === undefined && getAppState) {
    const parentCandidateId = parentAgentId ?? resolvedOwner;
    const parentCandidate = parentCandidateId ? getAppState().tasks?.[parentCandidateId] : undefined;
    if (isLocalAgentTask(parentCandidate) && parentCandidate.backgroundWaitFirstIdle != null) {
      inheritedFirstIdle = parentCandidate.backgroundWaitFirstIdle;
    }
  }

  const taskState: LocalAgentTaskState = {
    ...taskBase,
    type: 'local_agent',
    status: 'running',
    agentId,
    prompt,
    ...(promptIsNotice === true ? { promptIsNotice: true } : {}),
    ...(inheritedFirstIdle !== undefined ? { backgroundWaitFirstIdle: inheritedFirstIdle } : {}),
    selectedAgent,
    agentType: selectedAgent.agentType ?? 'general-purpose',
    isBuiltInAgent: isBuiltInAgent(selectedAgent),
    // densable vMr: always stamp effort/model
    effort: selectedAgent.effort,
    model,
    spawnedSubagent,
    ...(webFetchSavedFiles !== undefined ? { webFetchSavedFiles } : {}),
    ...(outputFileReadable === false ? { outputFileUnreadable: true } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    notificationTargetAgentId,
    ownerAgentId: resolvedOwner,
    parentAgentId,
    spawnDepth,
    abortController,
    unregisterCleanup,
    retrieved: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    isBackgrounded: false, // Not yet backgrounded - running in foreground
    pendingMessages: [],
    isIdle: false, // densable OSu isIdle:!1
    keepaliveReasons: new Set(),
    retain: false,
    diskLoaded: false,
  };

  // Create background signal promise
  let resolveBackgroundSignal: () => void;
  const backgroundSignal = new Promise<void>(resolve => {
    resolveBackgroundSignal = resolve;
  });
  getBackgroundSignalResolvers().set(agentId, resolveBackgroundSignal!);

  registerTask(taskState, setAppState);

  // Auto-background after timeout if configured
  let cancelAutoBackground: (() => void) | undefined;
  if (autoBackgroundMs !== undefined && autoBackgroundMs > 0) {
    let activeTimer: ReturnType<typeof setTimeout>;
    const onTimer = () => {
      runWithSession(capturedSession, () => {
        const registry = xm(setAppState, getAppState);
        if (!registry) return;
        const task = registry.get(agentId);
        if (isLocalAgentTask(task) && getAutoBackgroundHoldReason(task) === 'response_streaming') {
          activeTimer = setTimeout(onTimer, AUTO_BACKGROUND_RECHECK_MS);
          activeTimer.unref?.();
          return;
        }
        autoBackgroundAgentIfNotHeld(agentId, registry);
      });
    };
    activeTimer = setTimeout(onTimer, autoBackgroundMs);
    activeTimer.unref?.();
    cancelAutoBackground = () => clearTimeout(activeTimer);
  }

  return {
    taskId: agentId,
    backgroundSignal,
    cancelAutoBackground,
    outputFile: taskState.outputFile,
    abortController,
  };
}

const AUTO_BACKGROUND_RECHECK_MS = 1000;

/**
 * Gold `hOo` — returns why automatic backgrounding must hold for a foreground
 * local-agent task:
 * - `'call_queued_behind'` when a non-concurrency-safe tool is already queued
 *   behind its Agent tool call;
 * - `'response_streaming'` when the assistant response is still open so such a
 *   call may yet be queued.
 */
export function getAutoBackgroundHoldReason(
  task: LocalAgentTaskState,
): 'call_queued_behind' | 'response_streaming' | undefined {
  if (task.status !== 'running' || task.isBackgrounded || task.toolUseId === undefined) {
    return undefined;
  }
  const entry = exclusiveCallQueuedBehind.get(task.toolUseId);
  if (entry === undefined) {
    return undefined;
  }
  if (!entry.isQueued()) {
    return entry.mayYetBeQueued() ? 'response_streaming' : undefined;
  }
  if (!entry.holdLogged) {
    entry.holdLogged = true;
    logForDebugging(
      `[local-agent] subagent ${task.id} stays in the foreground: no automatic move to the background while a tool call that must run alone is queued behind its Agent call ${task.toolUseId}`,
    );
  }
  return 'call_queued_behind';
}

/** Gold `R1n` */
export function isAutoBackgroundHeld(task: LocalAgentTaskState): boolean {
  return getAutoBackgroundHoldReason(task) !== undefined;
}

/** Gold `yks` */
export function autoBackgroundAgentIfNotHeld(taskId: string, registry: TaskRegistry): boolean {
  const task = registry.get(taskId);
  if (isLocalAgentTask(task) && isAutoBackgroundHeld(task)) {
    return false;
  }
  return backgroundAgentTask(taskId, registry);
}

/**
 * Background a specific foreground agent task.
 * densable J5r: UE(status)&&!YC(task) → refuse (terminal non-parked).
 * @returns true if backgrounded successfully, false otherwise
 */
export function backgroundAgentTask(taskId: string, registry: TaskRegistry): boolean {
  const task = registry.get(taskId);
  if (!isLocalAgentTask(task) || task.isBackgrounded) {
    return false;
  }
  // densable T$e / Rde: terminal AND no live `agent:` children cannot promote.
  // failed/killed owners that still hold agent: children CAN promote.
  if (isTerminalTaskStatus(task.status) && !hasLiveAgentKeepaliveChildren(taskId, registry)) {
    return false;
  }

  let didBackground = false;
  registry.update(taskId, prevTask => {
    if (!isLocalAgentTask(prevTask) || prevTask.isBackgrounded) {
      return prevTask;
    }
    didBackground = true;
    return { ...prevTask, isBackgrounded: true };
  });
  // densable T$e n.update → updateTaskState already emits task_updated.

  // Resolve the background signal only when we actually flipped (official
  // J5r refuse paths already returned false). If already bg, leave resolver.
  if (didBackground) {
    const resolvers = backgroundSignalResolversBySession.peek(getBootstrapSession());
    const resolver = resolvers?.get(taskId);
    if (resolver) {
      resolver();
      resolvers?.delete(taskId);
    }
  }

  return didBackground;
}

/**
 * Unregister a foreground agent task when the agent completes without being backgrounded.
 * densable LSu: skip remove when JXt (owner still holds `agent:` keepalive children).
 */
export function unregisterAgentForeground(
  taskId: string,
  setAppState: SetAppState,
  getAppState?: () => AppState,
): void {
  // Clean up the background signal resolver
  backgroundSignalResolversBySession.peek(getBootstrapSession())?.delete(taskId);

  // densable JXt gate before remove
  const registry = xm(setAppState, getAppState);
  if (registry && hasLiveAgentKeepaliveChildren(taskId, registry)) {
    return;
  }

  let cleanupFn: (() => void) | undefined;

  setAppState(prev => {
    const task = prev.tasks[taskId];
    // Only remove if it's a foreground task (not backgrounded)
    if (!isLocalAgentTask(task) || task.isBackgrounded) {
      return prev;
    }

    // Capture cleanup function to call outside of updater
    cleanupFn = task.unregisterCleanup;

    const { [taskId]: removed, ...rest } = prev.tasks;
    const prevTranscripts = prev.transcripts;
    let nextTranscripts = prevTranscripts;
    if (prevTranscripts && taskId in prevTranscripts) {
      const { [taskId]: _removedTr, ...restTr } = prevTranscripts;
      nextTranscripts = restTr;
    }
    const viewingThis = prev.viewingAgentTaskId === taskId;
    return {
      ...prev,
      tasks: rest,
      ...(nextTranscripts !== prevTranscripts ? { transcripts: nextTranscripts } : {}),
      ...(viewingThis ? { viewingAgentTaskId: undefined, viewSelectionMode: 'none' as const } : {}),
    };
  });

  // Call cleanup outside of the state updater (avoid side effects in updater)
  cleanupFn?.();
}

/**
 * Official 2.1.335 #61 (`chunk-pdvw9w0p.js@37700`):
 * Store initial prompt `brief` messages alongside a background agent's
 * in-memory transcript so waking an agent in a `--no-session-persistence`
 * session does not lose its original task.
 */
const taskTranscriptBriefBySession = new RootSessionSlot<Map<string, Message[]>>(() => new Map());

export function storeTaskTranscriptBrief(
  taskId: string,
  brief: readonly Message[],
  setAppState?: (f: (prev: AppState) => AppState) => void,
): void {
  const copy = [...brief];
  taskTranscriptBriefBySession.of(getBootstrapSession()).set(taskId, copy);
  if (setAppState) {
    setAppState(prev => {
      const current = prev.transcripts?.[taskId] ?? EMPTY_TASK_TRANSCRIPT;
      return {
        ...prev,
        transcripts: {
          ...prev.transcripts,
          [taskId]: {
            ...current,
            brief: copy,
          },
        },
      };
    });
  }
}

export function getTaskTranscriptBrief(taskId: string, appState?: AppState): readonly Message[] | undefined {
  const fromState = appState?.transcripts?.[taskId]?.brief;
  if (Array.isArray(fromState) && fromState.length > 0) {
    return fromState;
  }
  return taskTranscriptBriefBySession.peek(getBootstrapSession())?.get(taskId);
}

/**
 * Official 2.1.337 #360 (`chunk-bd03k70m.js@745084` `_at`, `xat`, `XTe`):
 * Suppress `"Claude is waiting for your input"` notifications while a parked
 * background subagent is waiting on its own running command or Monitor watch.
 */
export function isParkedBackgroundAgent(task: TaskState | undefined): task is LocalAgentTaskState {
  if (!task || !isLocalAgentTask(task)) return false;
  if (task.quietlyParked === true) return false;
  if (task.status !== 'completed') return false;
  const reasons = task.keepaliveReasons;
  return reasons !== undefined && reasons.size > 0;
}

export function getAgentRunningChildShellsAndMonitors(
  agentId: string,
  tasks: Readonly<Record<string, TaskState>>,
): TaskState[] {
  return Object.values(tasks).filter(t => {
    if (t.status !== 'running') return false;
    const ownerId = (t as { agentId?: string }).agentId;
    if (ownerId !== agentId) return false;
    if (t.type === 'monitor_mcp' || t.type === 'monitor_ws') return true;
    if (t.type === 'local_bash' && (t as { isBackgrounded?: boolean }).isBackgrounded) {
      return true;
    }
    return false;
  });
}

/**
 * Official 2.1.337 #360 (`chunk-qbbhftzv.js@21906,27504,49481,60301` `Oli`/`HLa`):
 * classify long-lived dev servers / watchers (`serve_or_watch`) across env
 * assignments, chained shell segments, wrappers (`npx`/`bunx`/`uvx`/`nohup`),
 * package manager value flags (`npm --prefix ... run dev`), framework CLIs
 * (`next dev`, `vite`), and watch flags (`-w`/`--watch`/`--watchAll`/`--reload`)
 * so a parked agent's background dev server or watcher does not suppress
 * `"Claude is waiting for your input"` forever.
 */
const SERVE_OR_WATCH_BINARIES = new Set([
  'vite',
  'nodemon',
  'pm2',
  'http-server',
  'serve',
  'uvicorn',
  'gunicorn',
  'streamlit',
  'webpack-dev-server',
  'live-server',
  'browser-sync',
  'watchexec',
  'entr',
]);

const SERVE_OR_WATCH_SCRIPTS = new Set(['dev', 'develop', 'start', 'serve', 'server', 'watch', 'preview', 'storybook']);

const UNIVERSAL_WATCH_FLAGS = new Set(['--watch', '--watchAll', '--reload']);
const SHORT_W_WATCH_TOOLS = new Set([
  'tsc',
  'tsgo',
  'webpack',
  'jest',
  'vitest',
  'esbuild',
  'rollup',
  'parcel',
  'nodemon',
  'pytest',
]);

const PKG_MANAGER_VALUE_FLAGS = new Set([
  '--prefix',
  '-w',
  '--workspace',
  'workspace',
  '-C',
  '--cwd',
  '--dir',
  '--filter',
  '-F',
  '--config',
  '--userconfig',
]);

const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir']),
  npx: new Set(['-p', '--package', '-c', '--call']),
  uvx: new Set(['--from', '--with', '--python', '-p']),
  uv: new Set([
    '-n',
    '--name',
    '-p',
    '--prefix',
    '--cwd',
    '--directory',
    '--project',
    '--python',
    '--with',
    '--with-requirements',
    '--extra',
    '--group',
    '--env-file',
  ]),
  poetry: new Set(['-C', '--directory', '-P', '--project']),
  stdbuf: new Set(['-i', '-o', '-e']),
  nice: new Set(['-n']),
  exec: new Set(['-a']),
};

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function splitShellChainSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        cur += ch + command[i + 1]!;
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      cur += ch + command[i + 1]!;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    if (ch === '|') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let hasToken = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < segment.length) {
        cur += segment[i + 1]!;
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      cur += segment[i + 1]!;
      hasToken = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    // Stop before trailing background `&`
    if (ch === '&' && i === segment.length - 1) {
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

function commandBasename(token: string): string {
  const slash = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  return (slash >= 0 ? token.slice(slash + 1) : token).toLowerCase();
}

function isServeOrWatchScriptName(name: string): boolean {
  const lower = name.toLowerCase();
  if (SERVE_OR_WATCH_SCRIPTS.has(lower)) return true;
  const parts = lower.split(':');
  return parts.some(part => SERVE_OR_WATCH_SCRIPTS.has(part));
}

function unwrapCommandTokens(rawTokens: string[]): string[] {
  let tokens = [...rawTokens];
  let guard = 0;
  while (tokens.length > 0 && guard++ < 12) {
    // Strip leading env assignments (`FOO=bar ...`)
    while (tokens.length > 0 && ENV_ASSIGNMENT_RE.test(tokens[0]!)) {
      tokens.shift();
    }
    if (tokens.length === 0) break;
    const cmd = commandBasename(tokens[0]!);
    if (cmd === 'nohup' || cmd === 'setsid' || cmd === 'command' || cmd === 'time') {
      tokens.shift();
      continue;
    }
    if (
      cmd === 'env' ||
      cmd === 'npx' ||
      cmd === 'bunx' ||
      cmd === 'uvx' ||
      cmd === 'exec' ||
      cmd === 'stdbuf' ||
      cmd === 'nice'
    ) {
      const valueFlags = WRAPPER_VALUE_FLAGS[cmd];
      let idx = 1;
      while (idx < tokens.length) {
        const tok = tokens[idx]!;
        if (tok === '--') {
          idx++;
          break;
        }
        if (cmd === 'env' && ENV_ASSIGNMENT_RE.test(tok)) {
          idx++;
          continue;
        }
        if (tok.startsWith('-')) {
          idx++;
          if (valueFlags?.has(tok) && idx < tokens.length) idx++;
          continue;
        }
        break;
      }
      if (idx < tokens.length) {
        tokens = tokens.slice(idx);
        continue;
      }
      break;
    }
    if (cmd === 'bundle' && tokens[1] === 'exec' && tokens.length > 2) {
      tokens = tokens.slice(2);
      continue;
    }
    if (cmd === 'uv' || cmd === 'poetry' || cmd === 'pipenv' || cmd === 'pdm' || cmd === 'hatch') {
      const valueFlags = WRAPPER_VALUE_FLAGS[cmd];
      let idx = 1;
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
        const tok = tokens[idx]!;
        idx++;
        if (valueFlags?.has(tok) && idx < tokens.length) idx++;
      }
      if (tokens[idx] === 'run' && idx + 1 < tokens.length) {
        tokens = tokens.slice(idx + 1);
        continue;
      }
      break;
    }
    if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn' || cmd === 'bun') {
      let idx = 1;
      while (idx < tokens.length) {
        const tok = tokens[idx]!;
        if (PKG_MANAGER_VALUE_FLAGS.has(tok)) {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-')) {
          idx++;
          continue;
        }
        break;
      }
      const sub = tokens[idx];
      if ((sub === 'exec' || sub === 'dlx' || (cmd === 'bun' && sub === 'x')) && idx + 1 < tokens.length) {
        tokens = tokens.slice(idx + 1);
        if (tokens[0] === '--') tokens.shift();
        continue;
      }
      break;
    }
    break;
  }
  return tokens;
}

function classifySingleShellSegment(segment: string): 'serve_or_watch' | 'other' {
  const tokens = unwrapCommandTokens(tokenizeShellSegment(segment));
  if (tokens.length === 0) return 'other';
  const cmd = commandBasename(tokens[0]!);
  const args = tokens.slice(1);

  if (SERVE_OR_WATCH_BINARIES.has(cmd)) return 'serve_or_watch';

  // Universal watch flags matching official `ws = ["--watch", "--watchAll", "--reload"]`.
  for (const arg of args) {
    if (UNIVERSAL_WATCH_FLAGS.has(arg) || arg.startsWith('--watch=') || arg === '--watch-path') {
      return 'serve_or_watch';
    }
  }

  // Short `-w` watch flag for tools where `-w` means watch (not npm workspace).
  if (SHORT_W_WATCH_TOOLS.has(cmd) && args.includes('-w')) {
    return 'serve_or_watch';
  }
  if (cmd === 'bun' && args[0] === 'test' && args.includes('-w')) {
    return 'serve_or_watch';
  }

  // Package manager scripts (`npm --prefix web run dev`, `pnpm -F app dev`, `yarn start`, `bun dev`).
  if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn' || cmd === 'bun') {
    let idx = 0;
    while (idx < args.length) {
      const tok = args[idx]!;
      if (PKG_MANAGER_VALUE_FLAGS.has(tok)) {
        idx += 2;
        continue;
      }
      if (tok.startsWith('-')) {
        idx++;
        continue;
      }
      break;
    }
    let verb = args[idx];
    if (verb === 'run' || verb === 'run-script') {
      idx++;
      while (idx < args.length && args[idx]!.startsWith('-')) idx++;
      verb = args[idx];
    }
    if (verb && isServeOrWatchScriptName(verb)) {
      return 'serve_or_watch';
    }
    return 'other';
  }

  const firstPositional = args.find(a => !a.startsWith('-'))?.toLowerCase();
  switch (cmd) {
    case 'next':
      return firstPositional === 'dev' || firstPositional === 'start' ? 'serve_or_watch' : 'other';
    case 'nuxt':
    case 'nuxi':
    case 'astro':
    case 'remix':
    case 'react-router':
    case 'svelte-kit':
    case 'wrangler':
    case 'netlify':
    case 'vercel':
    case 'expo':
      return firstPositional === 'dev' || firstPositional === 'preview' ? 'serve_or_watch' : 'other';
    case 'gatsby':
      return firstPositional === 'develop' || firstPositional === 'serve' ? 'serve_or_watch' : 'other';
    case 'webpack':
      return firstPositional === 'serve' || firstPositional === 'watch' ? 'serve_or_watch' : 'other';
    case 'tsx':
      return firstPositional === 'watch' ? 'serve_or_watch' : 'other';
    case 'deno':
      if (firstPositional === 'serve') return 'serve_or_watch';
      if (firstPositional === 'task') {
        const taskIdx = args.indexOf('task');
        const taskName = taskIdx >= 0 ? args[taskIdx + 1] : undefined;
        return taskName && isServeOrWatchScriptName(taskName) ? 'serve_or_watch' : 'other';
      }
      return 'other';
    case 'cargo':
      return firstPositional === 'watch' ? 'serve_or_watch' : 'other';
    case 'flask':
    case 'flutter':
      return firstPositional === 'run' ? 'serve_or_watch' : 'other';
    case 'fastapi':
      return firstPositional === 'dev' || firstPositional === 'run' ? 'serve_or_watch' : 'other';
    case 'django-admin':
      return firstPositional === 'runserver' ? 'serve_or_watch' : 'other';
    case 'rails':
      return firstPositional === 'server' || firstPositional === 's' ? 'serve_or_watch' : 'other';
    case 'mix':
      return firstPositional === 'phx.server' ? 'serve_or_watch' : 'other';
    case 'jupyter':
      return firstPositional === 'notebook' || firstPositional === 'lab' || firstPositional === 'server'
        ? 'serve_or_watch'
        : 'other';
    case 'make':
    case 'just':
      return firstPositional && isServeOrWatchScriptName(firstPositional) ? 'serve_or_watch' : 'other';
    case 'python':
    case 'python3': {
      const mIdx = args.indexOf('-m');
      if (mIdx >= 0) {
        const mod = args[mIdx + 1]?.toLowerCase();
        if (
          mod === 'http.server' ||
          mod === 'uvicorn' ||
          mod === 'gunicorn' ||
          mod === 'streamlit' ||
          (mod === 'flask' && args.includes('run'))
        ) {
          return 'serve_or_watch';
        }
      }
      if (args.some(a => a.endsWith('manage.py')) && args.includes('runserver')) {
        return 'serve_or_watch';
      }
      return 'other';
    }
    default:
      return 'other';
  }
}

export function classifyBackgroundShellCommand(command: string): 'serve_or_watch' | 'other' {
  const trimmed = command.trim();
  if (!trimmed) return 'other';
  for (const segment of splitShellChainSegments(trimmed)) {
    if (classifySingleShellSegment(segment) === 'serve_or_watch') {
      return 'serve_or_watch';
    }
  }
  return 'other';
}

export function hasBackgroundAgentWaitingOnOwnCommandOrMonitor(
  tasks: Readonly<Record<string, TaskState>>,
  lastSubmitTime: number,
  classifyShellCommand: (command: string) => string | undefined = classifyBackgroundShellCommand,
): boolean {
  return Object.values(tasks).some(task => {
    if (!isParkedBackgroundAgent(task)) return false;
    const children = getAgentRunningChildShellsAndMonitors(task.id, tasks);
    return children.some(child => {
      if (child.startTime < lastSubmitTime) return false;
      if (child.type !== 'local_bash') return true;
      const bashChild = child as { kind?: string; command?: string };
      if (bashChild.kind === 'monitor') return true;
      if (typeof bashChild.command === 'string') {
        return classifyShellCommand(bashChild.command) !== 'serve_or_watch';
      }
      return true;
    });
  });
}

/**
 * Official 2.1.337 #336 (`chunk-bd03k70m.js`, `chunk-pevt6fwv.js`):
 * Wake a parked background subagent in terminal mode when a Monitor watch it
 * was waiting on terminates.
 */
let subagentResumeCallback: ((agentId: string, notice: string) => void) | undefined;

export function setTerminalSubagentResumeHandler(
  handler: ((agentId: string, notice: string) => void) | undefined,
): void {
  subagentResumeCallback = handler;
}

export function wakeParkedSubagentOnMonitorEnd(
  agentId: string,
  monitorEvent: { watchId: string; status: 'completed' | 'failed' | 'stopped'; summary: string },
  registry: TaskRegistry,
  onSubagentResume?: (agentId: string, notice: string) => void,
): boolean {
  const owner = registry.get(agentId);
  if (!owner || !isLocalAgentTask(owner)) return false;
  if (owner.status !== 'completed') return false;
  const notice = `Monitor watch ${monitorEvent.watchId} ended (${monitorEvent.status}): ${monitorEvent.summary}`;
  if (registry.mutateAppState) {
    queuePendingMessage(agentId, notice, registry.mutateAppState, {
      origin: { kind: 'task-notification' },
    });
  }
  const resumeFn = onSubagentResume ?? subagentResumeCallback;
  resumeFn?.(agentId, notice);
  return true;
}

/**
 * Official 2.1.345 (#218) — background handoff subagent routing preservation.
 * Ensures finished subagents remain addressable and receive user messages after
 * a session is moved to the background (`--bg` / left-arrow handoff).
 */
export type BackgroundHandoffSubagentEntry = {
  agentId: string;
  description?: string;
  status: 'running' | 'completed' | 'failed' | 'killed';
  worktreePath?: string;
  staysForBackgroundAgentAfterReply: boolean;
  pendingMessages?: string[];
};

export type BackgroundHandoffState = {
  kind: 'background_handoff';
  moveRunning: BackgroundHandoffSubagentEntry[];
  endedAgents: BackgroundHandoffSubagentEntry[];
};

let cachedHandoffEnvRaw: string | undefined;
let activeBackgroundHandoff: BackgroundHandoffState | undefined;

function getActiveBackgroundHandoffState(): BackgroundHandoffState | undefined {
  const raw = process.env.CLAUDE_BG_BACKGROUND_HANDOFF;
  if (!raw) {
    cachedHandoffEnvRaw = undefined;
    activeBackgroundHandoff = undefined;
    return undefined;
  }
  if (raw !== cachedHandoffEnvRaw) {
    cachedHandoffEnvRaw = raw;
    try {
      const parsed = JSON.parse(raw) as Partial<BackgroundHandoffState> | null;
      if (
        parsed &&
        parsed.kind === 'background_handoff' &&
        Array.isArray(parsed.moveRunning) &&
        Array.isArray(parsed.endedAgents)
      ) {
        activeBackgroundHandoff = {
          kind: 'background_handoff',
          moveRunning: parsed.moveRunning,
          endedAgents: parsed.endedAgents,
        };
      } else {
        activeBackgroundHandoff = undefined;
      }
    } catch {
      activeBackgroundHandoff = undefined;
    }
  }
  return activeBackgroundHandoff;
}

function recordBackgroundHandoffAgentEnded(agentId: string): void {
  const handoff = getActiveBackgroundHandoffState();
  if (!handoff) return;
  activeBackgroundHandoff = noteAgentsEnded(handoff, [agentId]);
}

type BackgroundHandoffTaskInput = TaskState | (Partial<LocalAgentTaskState> & { id: string; type: 'local_agent' });

export function staysForBackgroundAgentAfterReply(task: BackgroundHandoffTaskInput): boolean {
  if (!isLocalAgentTask(task)) return false;
  return task.status === 'running' || task.status === 'completed' || task.isBackgrounded === true;
}

export function buildBackgroundHandoffState(
  tasks: Readonly<Record<string, BackgroundHandoffTaskInput>>,
): BackgroundHandoffState {
  const moveRunning: BackgroundHandoffSubagentEntry[] = [];
  const endedAgents: BackgroundHandoffSubagentEntry[] = [];
  for (const task of Object.values(tasks)) {
    if (!isLocalAgentTask(task)) continue;
    const stays = staysForBackgroundAgentAfterReply(task);
    if (!stays) continue;
    const entry: BackgroundHandoffSubagentEntry = {
      agentId: task.id,
      description: task.description,
      status:
        task.status === 'running' || task.status === 'completed' || task.status === 'failed' || task.status === 'killed'
          ? task.status
          : 'completed',
      worktreePath: (task as { worktreePath?: string }).worktreePath,
      staysForBackgroundAgentAfterReply: stays,
      pendingMessages: Array.isArray(task.pendingMessages)
        ? task.pendingMessages.map(m =>
            typeof m === 'string' ? m : typeof m.text === 'string' ? m.text : JSON.stringify(m.text),
          )
        : undefined,
    };
    if (task.status === 'running') {
      moveRunning.push(entry);
    } else {
      endedAgents.push(entry);
    }
  }
  return {
    kind: 'background_handoff',
    moveRunning,
    endedAgents,
  };
}

/**
 * Official 2.1.345 (#218) — mark subagents as ended during background handoff
 * while preserving their routing metadata so incoming messages still reach them.
 */
export function noteAgentsEnded(
  handoff: BackgroundHandoffState,
  endedAgentIds: readonly string[],
): BackgroundHandoffState {
  if (endedAgentIds.length === 0) return handoff;
  const endedSet = new Set(endedAgentIds);
  const stillRunning: BackgroundHandoffSubagentEntry[] = [];
  const nextEnded = [...handoff.endedAgents];
  const existingEndedIds = new Set(nextEnded.map(a => a.agentId));
  for (const entry of handoff.moveRunning) {
    if (endedSet.has(entry.agentId)) {
      if (!existingEndedIds.has(entry.agentId)) {
        nextEnded.push({
          ...entry,
          status: 'completed',
          staysForBackgroundAgentAfterReply: true,
        });
        existingEndedIds.add(entry.agentId);
      }
    } else {
      stillRunning.push(entry);
    }
  }
  return {
    kind: 'background_handoff',
    moveRunning: stillRunning,
    endedAgents: nextEnded,
  };
}

/**
 * Official 2.1.345 (#218) — deliver a message to a finished subagent preserved
 * across `background_handoff`, queueing it into the task's pending inbox and
 * invoking the resume handler if wired.
 */
export function deliverMessageToHandedOffSubagent(
  handoff: BackgroundHandoffState,
  agentId: string,
  message: string,
  registry?: TaskRegistry,
  onSubagentResume?: (agentId: string, notice: string) => void,
): boolean {
  const target =
    handoff.endedAgents.find(a => a.agentId === agentId) ?? handoff.moveRunning.find(a => a.agentId === agentId);
  if (!target || !target.staysForBackgroundAgentAfterReply) return false;
  target.pendingMessages = [...(target.pendingMessages ?? []), message];
  if (registry?.mutateAppState && registry.get(agentId)) {
    queuePendingMessage(agentId, message, registry.mutateAppState, {
      origin: { kind: 'user' },
    });
  }
  const resumeFn = onSubagentResume ?? subagentResumeCallback;
  resumeFn?.(agentId, message);
  return true;
}

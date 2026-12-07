import type { RefObject } from 'react';
import * as React from 'react';
import {
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useVirtualScroll } from '../hooks/useVirtualScroll.js';
import {
  Box,
  Ns,
  useApp,
  type DOMElement,
  type ScrollBoxHandle,
  type ScrollViewport,
  type MatchPosition,
} from '@anthropic/ink';
import { TextHoverColorContext } from './design-system/ThemedText.js';
import { ScrollChromeContext } from './FullscreenLayout.js';

// Rows of breathing room above the target when we scrollTo.
const HEADROOM = 3;

import { logForDebugging } from '../utils/debug.js';
import { logError } from '../utils/log.js';
import { sleep } from '../utils/sleep.js';
import { plural } from '../utils/stringUtils.js';
import { renderableSearchText } from '../utils/transcriptSearch.js';
import type { RenderableMessage } from '../types/message.js';
import {
  messageHasUuid,
  messageRowSpan,
  messageSelectionRequestId,
  messageUuidPrefix,
  requestIdHoldingSelection,
  setUiSelectionRowHolding,
  UUID_PREFIX_LENGTH,
} from '../utils/plugins/uiSelectionRowHolding.js';
import { setTranscriptRevealHost, type TranscriptRevealBlock } from '../utils/plugins/transcriptReveal.js';
import { notifyUiViewScrolledBack } from '../utils/plugins/functionHooks/uiRender.js';
import type { ScrollPinRevealHost } from '../utils/scrollPin.js';
import {
  isNavigableMessage,
  type MessageActionsNav,
  type MessageActionsState,
  type NavigableMessage,
  stripSystemReminders,
  toolCallOf,
} from './messageActions.js';

/** densable `U0` — settle window after first land (ms). */
const REVEAL_SETTLE_MS = 2000;
/** densable `B0` — give-up timeout (ms). */
const REVEAL_GIVE_UP_MS = 3000;

/**
 * densable `$0` — requestId matches message uuid / tool_use id / grouped.
 */
function messageMatchesRevealRequestId(msg: RenderableMessage, requestId: string): boolean {
  if ('uuid' in msg && (msg as { uuid?: string }).uuid === requestId) return true;
  if (messageSelectionRequestId(msg) === requestId) return true;
  const row = msg as {
    type?: string;
    messages?: Array<{
      type?: string;
      uuid?: string;
      message?: { content?: Array<{ id?: string; tool_use_id?: string }> };
    }>;
  };
  if (row.type === 'grouped_tool_use' && Array.isArray(row.messages)) {
    return row.messages.some(inner => {
      const content = inner?.message?.content?.[0];
      return content?.id === requestId;
    });
  }
  if (row.type === 'collapsed_read_search' && Array.isArray(row.messages)) {
    return row.messages.some(
      inner =>
        (inner?.type === 'assistant' || inner?.type === 'user') && messageSelectionRequestId(inner) === requestId,
    );
  }
  return false;
}

/**
 * densable mfT cache — incremental itemKeys with collision counts.
 * Mutated in place across appends; rebuilt when prefix uuid chain breaks.
 */
export type VirtualItemKeyCache = {
  keys: string[];
  uuids: (string | undefined)[];
  seen: Map<string, number>;
  itemKey: ((msg: RenderableMessage, index?: number) => string) | null;
  loggedDups: Set<string>;
};

export function createVirtualItemKeyCache(): VirtualItemKeyCache {
  return {
    keys: [],
    uuids: [],
    seen: new Map(),
    itemKey: null,
    loggedDups: new Set(),
  };
}

/** densable mqm-ish short type label for dup error samples. */
function shortMsgType(msg: RenderableMessage): string {
  switch (msg.type) {
    case 'user':
    case 'assistant': {
      const block = (msg as { message?: { content?: unknown } }).message?.content;
      const first = Array.isArray(block) ? block[0] : undefined;
      const t =
        first && typeof first === 'object' && first !== null && 'type' in first
          ? String((first as { type: unknown }).type)
          : '?';
      return `${msg.type}/${t}`;
    }
    case 'system':
      return `system/${(msg as { subtype?: string }).subtype ?? '?'}`;
    case 'attachment':
      return `attachment/${(msg as { attachment?: { type?: string } }).attachment?.type ?? '?'}`;
    case 'grouped_tool_use':
    case 'collapsed_read_search':
      return msg.type;
    default:
      return String((msg as { type: string }).type);
  }
}

/**
 * densable mfT — build React itemKeys with `#N` suffix on sibling collisions.
 * When two messages share the same base key (upstream uuid-dup / conversationId
 * reuse), virtual list + React would otherwise remount/double-print long
 * streaming rows (2.1.229 #6).
 */
export function buildVirtualItemKeys(
  messages: readonly RenderableMessage[],
  itemKey: (msg: RenderableMessage, index?: number) => string,
  cache: VirtualItemKeyCache,
  typeLabel: (msg: RenderableMessage) => string = shortMsgType,
): string[] {
  let o = 0;
  if (cache.itemKey === itemKey && messages.length >= cache.keys.length) {
    const s = cache.keys.length;
    while (o < s && messages[o]?.uuid !== undefined && messages[o]?.uuid === cache.uuids[o]) o++;
  }
  if (o < cache.keys.length) {
    cache.keys = [];
    cache.uuids = [];
    cache.seen = new Map();
    o = 0;
  }
  cache.itemKey = itemKey;

  let firstDupSamples: Map<string, string> | null = null;
  for (; o < messages.length; o++) {
    const msg = messages[o]!;
    const base = itemKey(msg, o);
    const count = cache.seen.get(base);
    if (count === undefined) {
      cache.seen.set(base, 1);
      cache.keys.push(base);
    } else {
      cache.seen.set(base, count + 1);
      // densable: first occurrence keeps bare key; later get `#1`, `#2`, …
      cache.keys.push(`${base}#${count}`);
      if (!cache.loggedDups.has(base)) {
        cache.loggedDups.add(base);
        firstDupSamples ??= new Map();
        firstDupSamples.set(base, typeLabel(msg));
      }
    }
    cache.uuids.push(msg.uuid);
  }

  if (firstDupSamples) {
    const samples = [...firstDupSamples].slice(0, 3).map(([k, label]) => `[${label}] ×${cache.seen.get(k)}`);
    logError(
      new Error(
        `VirtualMessageList: duplicate sibling itemKeys (deduped via #N suffix; upstream uuid-dup): ${firstDupSamples.size} ${plural(firstDupSamples.size, 'key')}, ${samples.join(', ')}`,
      ),
    );
  }
  return cache.keys;
}

// Fallback extractor: lower + cache here for callers without the
// Messages.tsx tool-lookup path (tests, static contexts). Messages.tsx
// provides its own lowering cache that also handles tool extractSearchText.
const fallbackLowerCache = new WeakMap<RenderableMessage, string>();
function defaultExtractSearchText(msg: RenderableMessage): string {
  const cached = fallbackLowerCache.get(msg);
  if (cached !== undefined) return cached;
  const lowered = renderableSearchText(msg);
  fallbackLowerCache.set(msg, lowered);
  return lowered;
}

export type { StickyPrompt } from './stickyPromptTypes.js';

/** Huge pasted prompts (cat file | claude) can be MBs. Header wraps into
 *  2 rows via overflow:hidden — this just bounds the React prop size. */
const STICKY_TEXT_CAP = 500;

/** Imperative handle for transcript navigation. Methods compute matches
 *  HERE (renderableMessages indices are only valid inside this component —
 *  Messages.tsx filters and reorders, REPL can't compute externally). */
export type JumpHandle = {
  jumpToIndex: (i: number) => void;
  nextMessage?: () => void;
  prevMessage?: () => void;
  setSearchQuery: (q: string) => void;
  nextMatch: () => void;
  prevMatch: () => void;
  /** Capture current scrollTop as the incsearch anchor. Typing jumps
   *  around as preview; 0-matches snaps back here. Enter/n/N never
   *  restore (they don't call setSearchQuery with empty). Next / call
   *  overwrites. */
  setAnchor: () => void;
  /** Warm the search-text cache by extracting every message's text.
   *  Returns elapsed ms, or 0 if already warm (subsequent / in same
   *  transcript session). Yields before work so the caller can paint
   *  "indexing…" first. Caller shows "indexed in Xms" on resolve. */
  warmSearchIndex: () => Promise<number>;
  /** Manual scroll (j/k/PgUp/wheel) exited the search context. Clear
   *  positions (yellow goes away, inverse highlights stay). Next n/N
   *  re-establishes via step()→jump(). Wired from ScrollKeybindingHandler's
   *  onScroll — only fires for keyboard/wheel, not programmatic scrollTo. */
  disarmSearch: () => void;
};

type Props = {
  messages: RenderableMessage[];
  /** Official 2.1.328 subscribable ScrollViewport proxy. */
  scrollViewport: ScrollViewport;
  /** Invalidates heightCache on change — cached heights from a different
   *  width are wrong (text rewrap → black screen on scroll-up after widen). */
  columns: number;
  itemKey: (msg: RenderableMessage, index?: number) => string;
  renderItem: (msg: RenderableMessage, index: number) => React.ReactNode;
  /** Fires when a message Box is clicked (toggle per-message verbose). */
  onItemClick?: (msg: RenderableMessage) => void;
  /** Per-item filter — suppress hover/click for messages where the verbose
   *  toggle does nothing (text, file edits, etc). Defaults to all-clickable. */
  isItemClickable?: (msg: RenderableMessage) => boolean;
  /** Expanded items get a persistent grey bg (not just on hover). */
  isItemExpanded?: (msg: RenderableMessage) => boolean;
  /** PRE-LOWERED search text. Messages.tsx caches the lowered result
   *  once at warm time so setSearchQuery's per-keystroke loop does
   *  only indexOf (zero toLowerCase alloc). Falls back to a lowering
   *  wrapper on renderableSearchText for callers without the cache. */
  extractSearchText?: (msg: RenderableMessage) => string;
  /** Enable the sticky-prompt tracker. StickyTracker writes via
   *  ScrollChromeContext (not a callback prop) so state lives in
   *  FullscreenLayout instead of REPL. */
  trackStickyPrompt?: boolean;
  selectedIndex?: number;
  /** Nav handle lives here because height measurement lives here. */
  cursorNavRef?: React.Ref<MessageActionsNav>;
  setCursor?: (c: MessageActionsState | null) => void;
  jumpRef?: RefObject<JumpHandle | null>;
  /** Official 2.1.328 `ScrollPin.revealRef` — imperative reveal / release / rowHolding host. */
  revealRef?: RefObject<ScrollPinRevealHost | null>;
  /** Fires when search matches change (query edit, n/N). current is
   *  1-based for "3/47" display; 0 means no matches. */
  onSearchMatchesChange?: (count: number, current: number) => void;
  /** Paint existing DOM subtree to fresh Screen, scan. Element from the
   *  main tree (all providers). Message-relative positions (row 0 = el
   *  top). Works for any height — closes the tall-message gap. */
  scanElement?: (el: DOMElement) => MatchPosition[];
  /** Position-based CURRENT highlight. Positions known upfront (from
   *  scanElement), navigation = index arithmetic + scrollTo. rowOffset
   *  = message's current screen-top; positions stay stable. */
  setPositions?: (
    state: {
      positions: MatchPosition[];
      rowOffset: number;
      currentIdx: number;
    } | null,
  ) => void;
};

/**
 * Returns the text of a real user prompt, or null for anything else.
 * "Real" = what the human typed: not tool results, not XML-wrapped payloads
 * (<bash-stdout>, <command-message>, <teammate-message>, etc.), not meta.
 *
 * Two shapes land here: NormalizedUserMessage (normal prompts) and
 * AttachmentMessage with type==='queued_command' (prompts sent mid-turn
 * while a tool was executing — they get drained as attachments on the
 * next turn, see query.ts:1410). Both render as ❯-prefixed UserTextMessage
 * in the UI so both should stick.
 *
 * Leading <system-reminder> blocks are stripped before checking — they get
 * prepended to the stored text for Claude's context (memory updates, auto
 * mode reminders) but aren't what the user typed. Without stripping, any
 * prompt that happened to get a reminder is rejected by the startsWith('<')
 * check. Shows up on `cc -c` resumes where memory-update reminders are dense.
 */
const promptTextCache = new WeakMap<RenderableMessage, string | null>();

function stickyPromptText(msg: RenderableMessage): string | null {
  // Cache keyed on message object — messages are append-only and don't
  // mutate, so a WeakMap hit is always valid. The walk (StickyTracker,
  // per-scroll-tick) calls this 5-50+ times with the SAME messages every
  // tick; the system-reminder strip allocates a fresh string on each
  // parse. WeakMap self-GCs on compaction/clear (messages[] replaced).
  const cached = promptTextCache.get(msg);
  if (cached !== undefined) return cached;
  const result = computeStickyPromptText(msg);
  promptTextCache.set(msg, result);
  return result;
}

function computeStickyPromptText(msg: RenderableMessage): string | null {
  let raw: string | null = null;
  if (msg.type === 'user') {
    if (msg.isMeta || msg.isVisibleInTranscriptOnly) return null;
    const block = (msg.message.content as Array<{ type: string; text?: string }>)[0];
    if (block?.type !== 'text') return null;
    raw = block.text ?? null;
  } else if (
    msg.type === 'attachment' &&
    msg.attachment.type === 'queued_command' &&
    msg.attachment.commandMode !== 'task-notification' &&
    !msg.attachment.isMeta
  ) {
    const p = msg.attachment.prompt;
    raw =
      typeof p === 'string'
        ? p
        : (p as Array<{ type: string; text?: string }>)
            .flatMap(b => (b.type === 'text' ? [b.text ?? ''] : []))
            .join('\n');
  }
  if (raw === null) return null;

  const t = stripSystemReminders(raw);
  if (t.startsWith('<') || t === '') return null;
  return t;
}

/**
 * Virtualized message list for fullscreen mode. Split from Messages.tsx so
 * useVirtualScroll is called unconditionally (rules-of-hooks) — Messages.tsx
 * conditionally renders either this or a plain .map().
 *
 * The wrapping <Box ref> is the measurement anchor — MessageRow doesn't take
 * a ref. Single-child column Box passes Yoga height through unchanged.
 */
type VirtualItemProps = {
  itemKey: string;
  msg: RenderableMessage;
  measureRef: (key: string) => (el: DOMElement | null) => void;
  expanded: boolean | undefined;
  hovered: boolean;
  clickable: boolean;
  onClickK: (k: string, msg: RenderableMessage, cellIsBlank: boolean, isExpanded: boolean) => void;
  onEnterK: (k: string) => void;
  onLeaveK: (k: string) => void;
  children: React.ReactNode;
};

// Item wrapper with stable click handlers. The per-item closures were the
// `operationNewArrowFunction` leafs → `FunctionExecutable::finalizeUnconditionally`
// GC cleanup (16% of GC time during fast scroll). 3 closures × 60 mounted ×
// 10 commits/sec = 1800 closures/sec. With stable onClickK/onEnterK/onLeaveK
// threaded via itemKey, the closures here are per-item-per-render but CHEAP
// (just wrap the stable callback with k bound) and don't close over msg/idx
// which lets JIT inline them. The bigger win is inside: MessageRow.memo
// bails for unchanged msgs, skipping marked.lexer + formatToken.
//
// NOT React.memo'd — renderItem captures changing state (cursor, selectedIdx,
// verbose). Memoing with a comparator that ignores renderItem would use a
// STALE closure on bail (wrong selection highlight, stale verbose). Including
// renderItem in the comparator defeats memo since it's fresh each render.
function VirtualItem({
  itemKey: k,
  msg,
  measureRef,
  expanded,
  hovered,
  clickable,
  onClickK,
  onEnterK,
  onLeaveK,
  children,
}: VirtualItemProps): React.ReactNode {
  return (
    <Box
      ref={measureRef(k)}
      flexDirection="column"
      backgroundColor={expanded ? 'userMessageBackgroundHover' : undefined}
      // bg here masks useVirtualScroll's one-frame offset lag on expand —
      // don't move to the margined Box inside. paddingBottom mirrors the
      // tinted marginTop.
      paddingBottom={expanded ? 1 : undefined}
      onClick={
        clickable
          ? e => {
              if (e.hyperlinkUrl) return e.allowDefault();
              onClickK(k, msg, e.cellIsBlank, expanded === true);
            }
          : undefined
      }
      onMouseEnter={clickable ? () => onEnterK(k) : undefined}
      onMouseLeave={clickable ? () => onLeaveK(k) : undefined}
      hoverIgnoresBlankCells={!expanded}
    >
      <TextHoverColorContext.Provider value={hovered && !expanded ? 'text' : undefined}>
        {children}
      </TextHoverColorContext.Provider>
    </Box>
  );
}

export { shouldCompensateHeightShrinkage } from '../hooks/useVirtualScroll.js';

/**
 * Official 2.1.327 (#458): transcript search anchor keyed by message key +
 * rowsPast (or `'bottom'` when sticky) instead of a raw `scrollTop`, so
 * cancelling a search after scrolling far away in a long virtualized session
 * returns accurately even when unmeasured items changed the total height.
 */
export type SearchAnchor = 'bottom' | { key: string; rowsPast: number };

/**
 * Official 2.1.327 (#457): compute the next match message pointer and whether
 * a phantom/unmounted skip should continue. Bounded by `Math.min(20, matchCount)`
 * so 1-message match lists cleanly wrap around occurrences without aborting.
 */
export function advanceSearchMatchPointer(
  ptr: number,
  delta: 1 | -1,
  matchCount: number,
  skipped: number,
): { nextPtr: number; canSkipMore: boolean } | null {
  if (matchCount <= 0) return null;
  const nextPtr = (ptr + delta + matchCount) % matchCount;
  const canSkipMore = skipped + 1 < Math.min(20, matchCount);
  return { nextPtr, canSkipMore };
}

/**
 * Official 2.1.327 (#458): resolve the estimated scrollTop for nearest-match
 * selection given a `SearchAnchor` and the current virtualized offsets.
 */
export function resolveSearchAnchorScrollTop(
  anchor: SearchAnchor | null,
  keys: readonly string[],
  offsets: ArrayLike<number>,
  origin: number,
  scrollHeight: number,
  viewportHeight: number,
  fallbackScrollTop: number,
): number {
  if (anchor === 'bottom') {
    return Math.max(0, scrollHeight - viewportHeight);
  }
  if (anchor !== null) {
    const idx = keys.indexOf(anchor.key);
    if (idx >= 0 && idx < offsets.length) {
      return origin + offsets[idx]! + anchor.rowsPast;
    }
  }
  return fallbackScrollTop;
}

/**
 * Official 2.1.328 highlight scroll clamp: ScrollBox.scrollTo() writes raw y
 * before paint clamps it to `[0, maxScroll]`. Clamping `scrollTop + pendingDelta`
 * against `maxScroll = Math.max(0, scrollHeight - vpHeight)` keeps the yellow
 * current-match overlay aligned with the actual painted row near the bottom.
 */
export function computeClampedHighlightRowOffset(params: {
  top: number;
  vpTop: number;
  vpHeight: number;
  scrollHeight: number;
  scrollTop: number;
  pendingDelta: number;
}): { clampedScrollTop: number; lo: number; rowOffset: number } {
  const maxScroll = Math.max(0, params.scrollHeight - params.vpHeight);
  const clampedScrollTop = Math.max(0, Math.min(params.scrollTop + params.pendingDelta, maxScroll));
  const lo = params.top - clampedScrollTop;
  return { clampedScrollTop, lo, rowOffset: params.vpTop + lo };
}

/**
 * Official 2.1.337 (#377): clamp restored scroll offset to `[0, maxOffset]`
 * when cancelling transcript search (`ctrl+o`) deep inside a long message so
 * out-of-range offsets never crash virtual scroll or layout slicing.
 */
export function clampRestoredScrollOffset(targetOffset: number, scrollHeight: number, viewportHeight: number): number {
  if (!Number.isFinite(targetOffset)) return 0;
  const maxOffset = Math.max(0, scrollHeight - Math.max(0, viewportHeight));
  return Math.max(0, Math.min(Math.floor(targetOffset), maxOffset));
}

export function VirtualMessageList({
  messages,
  scrollViewport,
  columns,
  itemKey,
  renderItem,
  onItemClick,
  isItemClickable,
  isItemExpanded,
  extractSearchText = defaultExtractSearchText,
  trackStickyPrompt,
  selectedIndex,
  cursorNavRef,
  setCursor,
  jumpRef,
  revealRef,
  onSearchMatchesChange,
  scanElement,
  setPositions,
}: Props): React.ReactNode {
  const scrollRef = useMemo<RefObject<ScrollBoxHandle | null>>(
    () => ({
      get current() {
        return scrollViewport.handle;
      },
    }),
    [scrollViewport],
  );
  // densable mfT — incremental itemKeys with #N suffix on sibling collisions.
  // Streaming appends one message at a time; rebuilding the full string array
  // on every commit allocates O(n) per message (~1MB churn at 27k messages).
  // Append-only delta when the uuid prefix matches; full rebuild on
  // compaction, /clear, or itemKey change. Duplicate sibling keys (upstream
  // uuid-dup) get `#1`, `#2`, … so React/virtual scroll never mounts two
  // rows under the same key (2.1.229 #6 long-stream double-print/disappear).
  const keysCacheRef = useRef(createVirtualItemKeyCache());
  const keys = useMemo(
    () => buildVirtualItemKeys(messages, itemKey, keysCacheRef.current, shortMsgType),
    [messages, itemKey],
  );
  const {
    range,
    topSpacer,
    bottomSpacer,
    measureRef,
    spacerRef,
    offsets,
    getItemTop,
    getItemElement,
    getItemHeight,
    onLayout: onVirtualLayout,
    scrollToIndex,
  } = useVirtualScroll(scrollViewport, keys, columns);
  const [rawStart, rawEnd] = range;
  const end = Math.min(rawEnd, messages.length);
  const start = Math.min(rawStart, end);

  // Unmeasured (undefined height) falls through — assume visible.
  const isVisible = useCallback(
    (i: number) => {
      const h = getItemHeight(i);
      if (h === 0) return false;
      return isNavigableMessage(messages[i]!);
    },
    [getItemHeight, messages],
  );
  useImperativeHandle(cursorNavRef, (): MessageActionsNav => {
    const select = (m: NavigableMessage) =>
      setCursor?.({
        uuid: m.uuid ?? '',
        msgType: m.type as import('./messageActions.js').NavigableType,
        expanded: false,
        toolName: toolCallOf(m)?.name,
      });
    const selIdx = selectedIndex ?? -1;
    const scan = (from: number, dir: 1 | -1, pred: (i: number) => boolean = isVisible) => {
      for (let i = from; i >= 0 && i < messages.length; i += dir) {
        if (pred(i)) {
          select(messages[i]!);
          return true;
        }
      }
      return false;
    };
    const isUser = (i: number) => isVisible(i) && messages[i]!.type === 'user';
    return {
      // Entry via shift+↑ = same semantic as in-cursor shift+↑ (prevUser).
      enterCursor: () => scan(messages.length - 1, -1, isUser),
      navigatePrev: () => scan(selIdx - 1, -1),
      navigateNext: () => {
        if (scan(selIdx + 1, 1)) return;
        // Past last visible → exit + repin. Last message's TOP is at viewport
        // top (selection-scroll effect); its BOTTOM may be below the fold.
        scrollRef.current?.scrollToBottom();
        setCursor?.(null);
      },
      // type:'user' only — queued_command attachments look like prompts but have no raw UserMessage to rewind to.
      navigatePrevUser: () => scan(selIdx - 1, -1, isUser),
      navigateNextUser: () => scan(selIdx + 1, 1, isUser),
      navigateTop: () => scan(0, 1),
      navigateBottom: () => scan(messages.length - 1, -1),
      getSelected: () => (selIdx >= 0 ? (messages[selIdx] ?? null) : null),
    };
  }, [messages, selectedIndex, setCursor, isVisible]);
  // Two-phase jump + search engine. Read-through-ref so the handle stays
  // stable across renders — offsets/messages identity changes every render,
  // can't go in useImperativeHandle deps without recreating the handle.
  const jumpState = useRef({
    offsets,
    start,
    getItemElement,
    getItemTop,
    messages,
    keys,
    scrollToIndex,
  });
  jumpState.current = {
    offsets,
    start,
    getItemElement,
    getItemTop,
    messages,
    keys,
    scrollToIndex,
  };

  const rowHolding = useCallback(
    (selection: unknown): string | undefined => {
      const scroll = scrollRef.current;
      if (!scroll) return undefined;
      const node = scroll.getDomElement();
      const first = scroll.getViewportTop();
      const last = first + scroll.getViewportHeight() - 1;
      const { messages: msgs, getItemElement: getEl } = jumpState.current;
      const rows = msgs.flatMap((msg, index) => {
        const el = getEl(index);
        if (!el || !messageHasUuid(msg)) return [];
        const span = messageRowSpan(messageSelectionRequestId(msg), el);
        return span ? [span] : [];
      });
      return requestIdHoldingSelection(selection as never, { node, first, last }, rows);
    },
    [scrollRef],
  );

  useEffect(() => {
    setUiSelectionRowHolding(rowHolding);
    return () => setUiSelectionRowHolding(undefined);
  }, [rowHolding]);

  // densable 2.1.289 VML `reveal(requestId, block)` → FH vat / Xi.reveal.
  const revealPendingRef = useRef<{
    requestId: string;
    block: TranscriptRevealBlock;
    idx: number;
    messages: RenderableMessage[];
    landed?: { at: number; top: number; height: number; viewport: number };
    done: (ok: boolean) => void;
    cancelGiveUp: () => void;
  } | null>(null);
  const revealBusyRef = useRef(false);
  // Bumped when a reveal starts so the paint-tick effect re-arms rAF.
  const [revealEpoch, setRevealEpoch] = useState(0);

  const indexByRevealRequestId = useCallback((msgs: RenderableMessage[], requestId: string): number => {
    const exact = msgs.findIndex(msg => msg !== undefined && messageMatchesRevealRequestId(msg, requestId));
    if (exact >= 0) return exact;
    return msgs.findIndex(
      msg =>
        messageHasUuid(msg) &&
        requestId.length === msg.uuid.length &&
        messageUuidPrefix(msg) === requestId.slice(0, UUID_PREFIX_LENGTH),
    );
  }, []);

  const releaseReveal = useCallback(() => {
    const pending = revealPendingRef.current;
    if (pending) {
      pending.cancelGiveUp();
      pending.done(false);
      revealPendingRef.current = null;
    }
    revealBusyRef.current = false;
  }, []);

  const tickReveal = useCallback(
    (allowRemount: boolean) => {
      const pending = revealPendingRef.current;
      if (!pending) return;
      const scroll = scrollRef.current;
      if (!scroll) {
        // densable: missing viewport handle → fail reveal immediately.
        revealPendingRef.current = null;
        revealBusyRef.current = false;
        pending.cancelGiveUp();
        pending.done(false);
        return;
      }
      if (scroll.getPendingDelta() !== 0) {
        revealBusyRef.current = true;
        return;
      }
      const { messages: msgs, getItemElement, scrollToIndex } = jumpState.current;
      if (msgs !== pending.messages) {
        pending.messages = msgs;
        pending.idx = indexByRevealRequestId(msgs, pending.requestId);
      }
      if (pending.idx < 0) {
        // densable settle: lost Eb index → done(false) immediately (not only give-up).
        revealPendingRef.current = null;
        revealBusyRef.current = false;
        pending.cancelGiveUp();
        pending.done(false);
        return;
      }
      const now = performance.now();
      const { landed } = pending;
      if (landed && now - landed.at >= REVEAL_SETTLE_MS) {
        // First land already resolved the Promise; drop settle tracking.
        revealPendingRef.current = null;
        revealBusyRef.current = false;
        return;
      }
      const el = getItemElement(pending.idx);
      if (!el) {
        if (allowRemount) {
          scrollToIndex(pending.idx);
          pending.landed = landed && { ...landed, top: -1, height: -1 };
        }
        return;
      }
      const yoga = el.yogaNode;
      if (!yoga || yoga.getComputedWidth() === 0) return;
      const height = yoga.getComputedHeight();
      const top = yoga.getComputedTop();
      // Height 0: still scrollToElement, then wait for a real height (official Bt===0).
      if (height === 0) {
        scroll.scrollToElement(el, 0, { block: pending.block });
        return;
      }
      const viewport = scroll.getViewportHeight();
      if (landed && landed.top === top && landed.height === height && landed.viewport === viewport) {
        return;
      }
      scroll.scrollToElement(el, 0, { block: pending.block });
      pending.landed = {
        at: landed?.at ?? now,
        top,
        height,
        viewport,
      };
      if (!landed) {
        pending.cancelGiveUp();
        pending.done(true);
      }
    },
    [scrollRef, indexByRevealRequestId],
  );

  // densable `Wt` — layout-pass listener: reveal tick and `wb` `ut`
  // (height-shrinkage compensation is handled by useVirtualScroll's largeShrink → setRemeasureTick).
  const onLayout = useCallback(() => {
    tickReveal(false);
    onVirtualLayout();
  }, [tickReveal, onVirtualLayout]);

  const revealMessage = useCallback(
    (requestId: string, block: TranscriptRevealBlock = 'nearest'): Promise<boolean> | null => {
      releaseReveal();
      revealBusyRef.current = true;
      const { messages: msgs } = jumpState.current;
      const idx = indexByRevealRequestId(msgs, requestId);
      if (!scrollRef.current || idx < 0) {
        revealBusyRef.current = false;
        return null;
      }
      return new Promise<boolean>(resolve => {
        let settled = false;
        const done = (ok: boolean) => {
          if (settled) return;
          settled = true;
          revealBusyRef.current = false;
          resolve(ok);
        };
        const timeout = setTimeout(() => {
          const cur = revealPendingRef.current;
          if (cur) {
            revealPendingRef.current = null;
            revealBusyRef.current = false;
            cur.done(false);
          } else {
            revealBusyRef.current = false;
          }
        }, REVEAL_GIVE_UP_MS);
        revealPendingRef.current = {
          requestId,
          block,
          idx,
          messages: msgs,
          landed: undefined,
          done,
          cancelGiveUp: () => clearTimeout(timeout),
        };
        setRevealEpoch(n => n + 1);
        tickReveal(true);
      });
    },
    [scrollRef, indexByRevealRequestId, releaseReveal, tickReveal],
  );

  useImperativeHandle(
    revealRef,
    () => ({
      reveal: revealMessage,
      release: releaseReveal,
      rowHolding,
    }),
    [revealMessage, releaseReveal, rowHolding],
  );

  useEffect(() => {
    setTranscriptRevealHost({
      reveal: revealMessage,
      release: releaseReveal,
    });
    return () => {
      releaseReveal();
      setTranscriptRevealHost(undefined);
    };
  }, [revealMessage, releaseReveal]);

  // densable paint tick — rAF while pending (not every React render).
  useEffect(() => {
    if (!revealPendingRef.current) return;
    let raf = 0;
    let alive = true;
    const loop = () => {
      if (!alive || !revealPendingRef.current) return;
      tickReveal(true);
      if (alive && revealPendingRef.current) {
        raf = requestAnimationFrame(loop);
      }
    };
    raf = requestAnimationFrame(loop);
    return () => {
      alive = false;
      if (raf) cancelAnimationFrame(raf);
    };
  }, [tickReveal, revealEpoch]);

  // Keep cursor-selected message visible. offsets rebuilds every render
  // — as a bare dep this re-pinned on every mousewheel tick. Read through
  // jumpState instead; past-overscan jumps land via scrollToIndex, next
  // nav is precise.
  useEffect(() => {
    if (selectedIndex === undefined) return;
    const s = jumpState.current;
    const el = s.getItemElement(selectedIndex);
    if (el) {
      scrollRef.current?.scrollToElement(el, 1);
    } else {
      s.scrollToIndex(selectedIndex);
    }
  }, [selectedIndex, scrollRef]);

  // Pending seek request. jump() sets this + bumps seekGen. The seek
  // effect fires post-paint (passive effect — after resetAfterCommit),
  // checks if target is mounted. Yes → scan+highlight. No → re-estimate
  // with a fresher anchor (start moved toward idx) and scrollTo again.
  const scanRequestRef = useRef<{
    idx: number;
    wantLast: boolean;
    tries: number;
    skipped: number;
  } | null>(null);
  // Message-relative positions from scanElement. Row 0 = message top.
  // Stable across scroll — highlight computes rowOffset fresh. msgIdx
  // for computing rowOffset = getItemTop(msgIdx) - scrollTop.
  const elementPositions = useRef<{
    msgIdx: number;
    positions: MatchPosition[];
  }>({ msgIdx: -1, positions: [] });
  // One-deep queue: n/N arriving mid-seek gets stored (not dropped) and
  // fires after the seek completes. Holding n stays smooth without
  // queueing 30 jumps. Latest press overwrites — we want the direction
  // the user is going NOW, not where they were 10 keypresses ago.
  const pendingStepRef = useRef<1 | -1 | 0>(0);
  // step + highlight via ref so the seek effect reads latest without
  // closure-capture or deps churn.
  const stepRef = useRef<(d: 1 | -1, skipped?: number) => void>(() => {});
  const highlightRef = useRef<(ord: number) => void>(() => {});
  const scrollToAnchoredRef = useRef<(idx: number, rowsPast?: number) => void>(() => {});
  const searchState = useRef({
    matches: [] as number[], // deduplicated msg indices
    ptr: 0,
    screenOrd: 0,
    // Cumulative engine-occurrence count before each matches[k]. Lets us
    // compute a global current index: prefixSum[ptr] + screenOrd + 1.
    // Engine-counted (indexOf on extractSearchText), not render-counted —
    // close enough for the badge; exact counts would need scanElement on
    // every matched message (~1-3ms × N). total = prefixSum[matches.length].
    prefixSum: [] as number[],
  });
  // Official 2.1.327 (#458): message-key anchor at the moment / was pressed.
  // Incsearch preview-jumps and cancel snap back to this anchor accurately
  // even when virtualized height measurements shifted during search.
  const searchAnchor = useRef<SearchAnchor | null>(null);
  const restoreAnchorPendingRef = useRef(false);
  const indexWarmed = useRef(false);

  // Scroll target for message i: land at MESSAGE TOP. est = top - HEADROOM
  // so lo = top - est = HEADROOM ≥ 0 (or lo = top if est clamped to 0).
  // Post-clamp read-back in jump() handles the scrollHeight boundary.
  // No frac (render transform didn't respect it), no monotone clamp
  // (was a safety net for frac garbage — without frac, est IS the next
  // message's top, spam-n/N converges because message tops are ordered).
  function targetFor(i: number): number {
    const top = jumpState.current.getItemTop(i);
    return Math.max(0, top - HEADROOM);
  }

  // Highlight positions[ord]. Positions are MESSAGE-RELATIVE (row 0 =
  // element top, from scanElement). Compute rowOffset = getItemTop -
  // scrollTop fresh. If ord's position is off-viewport, scroll to bring
  // it in, recompute rowOffset. setPositions triggers overlay write.
  function highlight(ord: number): void {
    const s = scrollRef.current;
    const { msgIdx, positions } = elementPositions.current;
    if (!s || positions.length === 0 || msgIdx < 0) {
      setPositions?.(null);
      return;
    }
    const idx = Math.max(0, Math.min(ord, positions.length - 1));
    const p = positions[idx]!;
    const top = jumpState.current.getItemTop(msgIdx);
    // lo = item's position within scroll content (wrapper-relative).
    // viewportTop = where the scroll content starts on SCREEN (after
    // ScrollBox padding/border + any chrome above). Highlight writes to
    // screen-absolute, so rowOffset = viewportTop + lo. Observed: off-by-
    // 1+ without viewportTop (FullscreenLayout has paddingTop=1 on the
    // ScrollBox, plus any header above).
    const vpTop = s.getViewportTop();
    const vp = s.getViewportHeight();
    let { lo } = computeClampedHighlightRowOffset({
      top,
      vpTop,
      vpHeight: vp,
      scrollHeight: s.getScrollHeight(),
      scrollTop: s.getScrollTop(),
      pendingDelta: s.getPendingDelta(),
    });
    let screenRow = vpTop + lo + p.row;
    // Off viewport → scroll to bring it in (HEADROOM from top).
    // scrollTo commits sync; clamp read-back against maxScroll so rowOffset
    // matches the painted screen row even near the bottom of the transcript.
    if (screenRow < vpTop || screenRow >= vpTop + vp) {
      s.scrollTo(Math.max(0, top + p.row - HEADROOM));
      ({ lo } = computeClampedHighlightRowOffset({
        top,
        vpTop,
        vpHeight: vp,
        scrollHeight: s.getScrollHeight(),
        scrollTop: s.getScrollTop(),
        pendingDelta: s.getPendingDelta(),
      }));
      screenRow = vpTop + lo + p.row;
    }
    setPositions?.({ positions, rowOffset: vpTop + lo, currentIdx: idx });
    // Badge: global current = sum of occurrences before this msg + ord+1.
    // prefixSum[ptr] is engine-counted (indexOf on extractSearchText);
    // may drift from render-count for ghost messages but close enough —
    // badge is a rough location hint, not a proof.
    const st = searchState.current;
    const total = st.prefixSum.at(-1) ?? 0;
    const current = (st.prefixSum[st.ptr] ?? 0) + idx + 1;
    onSearchMatchesChange?.(total, current);
    logForDebugging(
      `highlight(i=${msgIdx}, ord=${idx}/${positions.length}): ` +
        `pos={row:${p.row},col:${p.col}} lo=${lo} screenRow=${screenRow} ` +
        `badge=${current}/${total}`,
    );
  }
  highlightRef.current = highlight;

  // Seek effect. jump() sets scanRequestRef + scrollToIndex + bump.
  // bump → re-render → useVirtualScroll mounts the target (scrollToIndex
  // guarantees this — scrollTop and topSpacer agree via the same
  // offsets value) → resetAfterCommit paints → this passive effect
  // fires POST-PAINT with the element mounted. Precise scrollTo + scan.
  //
  // Dep is ONLY seekGen — effect doesn't re-run on random renders
  // (onSearchMatchesChange churn during incsearch).
  const [seekGen, setSeekGen] = useState(0);
  const bumpSeek = useCallback(() => setSeekGen(g => g + 1), []);

  useEffect(() => {
    if (restoreAnchorPendingRef.current) {
      restoreAnchorPendingRef.current = false;
      const anchor = searchAnchor.current;
      const scroll = scrollRef.current;
      if (anchor === 'bottom') {
        scroll?.scrollToBottom();
      } else if (anchor !== null) {
        const idx = jumpState.current.keys.indexOf(anchor.key);
        if (idx >= 0 && idx < jumpState.current.messages.length) {
          const safeRowsPast = Math.max(0, Number.isFinite(anchor.rowsPast) ? anchor.rowsPast : 0);
          scrollToAnchoredRef.current(idx, safeRowsPast);
        } else if (scroll) {
          // Official 2.1.337 (#377): anchor message disappeared/compacted while searching — clamp safely.
          scroll.scrollTo(
            clampRestoredScrollOffset(scroll.getScrollTop(), scroll.getScrollHeight(), scroll.getViewportHeight()),
          );
        }
      }
    }
    const req = scanRequestRef.current;
    if (!req) return;
    const { idx, wantLast, tries, skipped } = req;
    const s = scrollRef.current;
    if (!s) return;
    const { getItemElement, getItemTop, scrollToIndex } = jumpState.current;
    const el = getItemElement(idx);
    const h = el?.yogaNode?.getComputedHeight() ?? 0;
    const skipNext = () => {
      const next = advanceSearchMatchPointer(
        searchState.current.ptr,
        wantLast ? -1 : 1,
        searchState.current.matches.length,
        skipped,
      );
      if (next?.canSkipMore) {
        stepRef.current(wantLast ? -1 : 1, skipped + 1);
      }
    };

    if (!el || h === 0) {
      // Not mounted after scrollToIndex. Shouldn't happen — scrollToIndex
      // guarantees mount by construction (scrollTop and topSpacer agree
      // via the same offsets value). Sanity: retry once, then skip.
      if (tries > 1) {
        scanRequestRef.current = null;
        logForDebugging(`seek(i=${idx}): no mount after scrollToIndex, skip`);
        skipNext();
        return;
      }
      scanRequestRef.current = { idx, wantLast, tries: tries + 1, skipped };
      scrollToIndex(idx);
      bumpSeek();
      return;
    }

    scanRequestRef.current = null;
    // Official 2.1.337 (#378): anchor via scrollToElement with explicit block
    // AND precise scrollTo fallback so fullscreen search matches always scroll
    // into view even when element height/top shifts across initial render.
    const itemTop = getItemTop(idx);
    if (itemTop >= 0) {
      s.scrollTo(Math.max(0, itemTop - HEADROOM));
    }
    s.scrollToElement(el, Math.max(0, -HEADROOM), { block: 'start' });
    const positions = scanElement?.(el) ?? [];
    elementPositions.current = { msgIdx: idx, positions };
    logForDebugging(`seek(i=${idx} t=${tries}): ${positions.length} positions`);
    if (positions.length === 0) {
      // Phantom — engine matched, render didn't. Auto-advance up to cap.
      skipNext();
      return;
    }
    const ord = wantLast ? positions.length - 1 : 0;
    searchState.current.screenOrd = ord;
    const targetMatch = positions[ord];
    if (targetMatch !== undefined) {
      s.scrollToElement(el, Math.max(0, targetMatch.row - HEADROOM), { block: 'nearest' });
    }
    highlightRef.current(ord);
    const pending = pendingStepRef.current;
    if (pending) {
      pendingStepRef.current = 0;
      stepRef.current(pending);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seekGen]);

  // Scroll to message i's top, arm scanPending. scan-effect reads fresh
  // screen next tick. wantLast: N-into-message — screenOrd = length-1.
  function jump(i: number, wantLast: boolean, skipped = 0): void {
    const s = scrollRef.current;
    if (!s) return;
    releaseReveal();
    const js = jumpState.current;
    const { getItemElement, scrollToIndex } = js;
    // offsets is a Float64Array whose .length is the allocated buffer (only
    // grows) — messages.length is the logical item count.
    if (i < 0 || i >= js.messages.length) return;
    // Clear stale highlight before scroll. Between now and the seek
    // effect's highlight, inverse-only from scan-highlight shows.
    setPositions?.(null);
    elementPositions.current = { msgIdx: -1, positions: [] };
    scanRequestRef.current = { idx: i, wantLast, tries: 0, skipped };
    promptJumpIdxRef.current = i;
    const el = getItemElement(i);
    const h = el?.yogaNode?.getComputedHeight() ?? 0;
    // Mounted → precise scrollTo. Unmounted → scrollToIndex mounts it
    // (scrollTop and topSpacer agree via the same offsets value — exact
    // by construction, no estimation). Seek effect does the precise
    // scrollTo after paint either way.
    if (el && h > 0) {
      s.scrollTo(targetFor(i));
    } else {
      scrollToIndex(i);
    }
    bumpSeek();
  }

  // Advance screenOrd within elementPositions. Exhausted → ptr advances,
  // jump to next matches[ptr], re-scan. Phantom (scan found 0 after
  // jump) triggers auto-advance from scan-effect bounded by `skipped`.
  function step(delta: 1 | -1, skipped = 0): void {
    releaseReveal();
    const st = searchState.current;
    const { matches, prefixSum } = st;
    const total = prefixSum.at(-1) ?? 0;
    if (matches.length === 0) return;

    // Seek in-flight — queue this press (one-deep, latest overwrites).
    // The seek effect fires it after highlight.
    if (scanRequestRef.current) {
      pendingStepRef.current = delta;
      return;
    }

    const { positions } = elementPositions.current;
    const newOrd = st.screenOrd + delta;
    if (newOrd >= 0 && newOrd < positions.length) {
      st.screenOrd = newOrd;
      highlight(newOrd); // updates badge internally
      return;
    }

    // Exhausted visible. Advance ptr → jump → re-scan.
    const advanced = advanceSearchMatchPointer(st.ptr, delta, matches.length, skipped);
    if (!advanced) return;
    const ptr = advanced.nextPtr;
    st.ptr = ptr;
    st.screenOrd = 0; // resolved after scan (wantLast → length-1)
    jump(matches[ptr]!, delta < 0, skipped);
    // screenOrd will resolve after scan. Best-effort: prefixSum[ptr] + 0
    // for n (first pos), prefixSum[ptr+1] for N (last pos = count-1).
    // The scan-effect's highlight will be the real value; this is a
    // pre-scan placeholder so the badge updates immediately.
    const placeholder = delta < 0 ? (prefixSum[ptr + 1] ?? total) : prefixSum[ptr]! + 1;
    onSearchMatchesChange?.(total, placeholder);
  }
  stepRef.current = step;

  const promptJumpIdxRef = useRef<number | null>(null);
  const pendingJumpRef = useRef<{ idx: number; rowsPast?: number } | null>(null);

  function getFirstContentMarginTop(el: DOMElement): number {
    let marginTop = 0;
    let cur = el.childNodes[0];
    while (cur && cur.nodeName !== '#text' && 'yogaNode' in cur && cur.yogaNode) {
      marginTop += cur.yogaNode.getComputedTop();
      cur = cur.childNodes[0];
    }
    return marginTop;
  }

  function scrollToMessageElement(s: ScrollBoxHandle, el: DOMElement, top: number, rowsPast?: number): void {
    if (rowsPast !== undefined) {
      const clamped = clampRestoredScrollOffset(
        top + Math.max(0, rowsPast),
        s.getScrollHeight(),
        s.getViewportHeight(),
      );
      s.scrollTo(clamped);
      return;
    }
    const marginTop = getFirstContentMarginTop(el);
    s.scrollTo(Math.max(0, top + marginTop));
    s.scrollToElement(el, marginTop, { block: 'start' });
  }

  function getAnchorIfVisible(): number | null {
    const idx = promptJumpIdxRef.current;
    const s = scrollRef.current;
    if (idx === null || !s) return idx;
    const { getItemElement: getEl, getItemTop: getTop } = jumpState.current;
    const top = getTop(idx);
    const h = getEl(idx)?.yogaNode?.getComputedHeight() ?? 0;
    const scrollTop = s.getScrollTop();
    return top >= 0 && top + Math.max(h, 1) > scrollTop && top < scrollTop + s.getViewportHeight() ? idx : null;
  }

  function findPromptFrom(from: number, dir: 1 | -1): number {
    const { messages: msgs } = jumpState.current;
    for (let i = from + dir; i >= 0 && i < msgs.length; i += dir) {
      if (stickyPromptText(msgs[i]!) !== null) return i;
    }
    return -1;
  }

  function findCurrentScrollIndex(): number {
    const s = scrollRef.current;
    const { offsets: offs, start: st, getItemTop: getTop, messages: msgs } = jumpState.current;
    const len = msgs.length;
    if (!s || len === 0) return -1;
    const targetTop = s.getScrollTop();
    const firstTop = getTop(st);
    if (firstTop >= 0 && firstTop <= targetTop) {
      let cur = st;
      for (let i = st; i < len; i++) {
        const top = getTop(i);
        if (top < 0 || top > targetTop) break;
        cur = i;
      }
      return cur;
    }
    const origin = firstTop >= 0 ? firstTop - offs[st]! : 0;
    const relTop = targetTop - origin;
    let lo = 0;
    let hi = len - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (offs[mid]! <= relTop) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  function scrollToMessageIndex(idx: number, rowsPast?: number): void {
    const s = scrollRef.current;
    const { messages: msgs, getItemElement: getEl, scrollToIndex: scrollIdx } = jumpState.current;
    if (!s || idx < 0 || idx >= msgs.length) return;
    releaseReveal();
    scanRequestRef.current = null;
    pendingStepRef.current = 0;
    if (s.getPendingDelta() !== 0) {
      s.scrollTo(s.getScrollTop());
    }
    const el = getEl(idx);
    const yoga = el?.yogaNode;
    const h = yoga?.getComputedHeight() ?? 0;
    if (el && yoga && h > 0 && yoga.getComputedWidth() > 0) {
      pendingJumpRef.current = null;
      scrollToMessageElement(s, el, yoga.getComputedTop(), rowsPast);
      return;
    }
    pendingJumpRef.current = { idx, rowsPast };
    if (!el) scrollIdx(idx);
    bumpSeek();
  }
  scrollToAnchoredRef.current = scrollToMessageIndex;

  useEffect(() => {
    const pending = pendingJumpRef.current;
    if (pending === null) return;
    const s = scrollRef.current;
    const el = jumpState.current.getItemElement(pending.idx);
    const yoga = el?.yogaNode;
    const h = yoga?.getComputedHeight() ?? 0;
    if (s && el && yoga && h > 0 && yoga.getComputedWidth() > 0) {
      pendingJumpRef.current = null;
      scrollToMessageElement(s, el, yoga.getComputedTop(), pending.rowsPast);
    }
  });

  useImperativeHandle(
    jumpRef,
    () => ({
      // Non-search jump (sticky header click, etc). No scan, no positions.
      jumpToIndex: (i: number) => {
        const s = scrollRef.current;
        if (s) {
          releaseReveal();
          pendingJumpRef.current = null;
          s.scrollTo(targetFor(i));
        }
      },
      nextMessage: () => {
        const cur = getAnchorIfVisible() ?? findCurrentScrollIndex();
        if (cur < 0) return;
        const next = findPromptFrom(cur, 1);
        if (next < 0) return;
        scrollToMessageIndex(next);
        promptJumpIdxRef.current = next;
      },
      prevMessage: () => {
        const anchor = getAnchorIfVisible();
        const cur = anchor ?? findCurrentScrollIndex();
        if (cur < 0) return;
        const s = scrollRef.current;
        const el = anchor === null ? jumpState.current.getItemElement(cur) : null;
        const target =
          s &&
          el &&
          stickyPromptText(jumpState.current.messages[cur]!) !== null &&
          jumpState.current.getItemTop(cur) + getFirstContentMarginTop(el) < s.getScrollTop()
            ? cur
            : findPromptFrom(cur, -1);
        if (target < 0) return;
        scrollToMessageIndex(target);
        promptJumpIdxRef.current = target;
      },
      setSearchQuery: (q: string) => {
        // New search invalidates everything.
        releaseReveal();
        pendingJumpRef.current = null;
        scanRequestRef.current = null;
        restoreAnchorPendingRef.current = false;
        elementPositions.current = { msgIdx: -1, positions: [] };
        setPositions?.(null);
        const lq = q.toLowerCase();
        // One entry per MESSAGE (deduplicated). Boolean "does this msg
        // contain the query". ~10ms for 9k messages with cached lowered.
        const matches: number[] = [];
        // Per-message occurrence count → prefixSum for global current
        // index. Engine-counted (cheap indexOf loop); may differ from
        // render-count (scanElement) for ghost/phantom messages but close
        // enough for the badge. The badge is a rough location hint.
        const prefixSum: number[] = [0];
        if (lq) {
          const msgs = jumpState.current.messages;
          for (let i = 0; i < msgs.length; i++) {
            const msg = msgs[i];
            if (msg === undefined) continue;
            const text = extractSearchText(msg);
            let pos = text.indexOf(lq);
            let cnt = 0;
            while (pos >= 0) {
              cnt++;
              pos = text.indexOf(lq, pos + lq.length);
            }
            if (cnt > 0) {
              matches.push(i);
              prefixSum.push(prefixSum.at(-1)! + cnt);
            }
          }
        }
        const total = prefixSum.at(-1)!;
        // Nearest MESSAGE to the anchor. <= so ties go to later.
        let ptr = 0;
        const s = scrollRef.current;
        const { offsets, start, getItemTop, keys: ks } = jumpState.current;
        const firstTop = getItemTop(start);
        const origin = firstTop >= 0 ? firstTop - offsets[start]! : 0;
        const anchor = searchAnchor.current;
        if (matches.length > 0 && s) {
          const curTop = resolveSearchAnchorScrollTop(
            anchor,
            ks,
            offsets,
            origin,
            s.getScrollHeight(),
            s.getViewportHeight(),
            s.getScrollTop(),
          );
          let best = Infinity;
          for (let k = 0; k < matches.length; k++) {
            const d = Math.abs(origin + offsets[matches[k]!]! - curTop);
            if (d <= best) {
              best = d;
              ptr = k;
            }
          }
          logForDebugging(
            `setSearchQuery('${q}'): ${matches.length} msgs · ptr=${ptr} ` +
              `msgIdx=${matches[ptr]} curTop=${curTop} origin=${origin}`,
          );
        }
        searchState.current = { matches, ptr, screenOrd: 0, prefixSum };
        if (matches.length > 0) {
          // wantLast=true: preview the LAST occurrence in the nearest
          // message. At sticky-bottom (common / entry), nearest is the
          // last msg; its last occurrence is closest to where the user
          // was — minimal view movement. n advances forward from there.
          jump(matches[ptr]!, true);
        } else if (anchor !== null) {
          // Official 2.1.327 (#458): restore keyed anchor (or bottom) via
          // scrollToMessageIndex so long virtualized sessions land accurately.
          restoreAnchorPendingRef.current = true;
          bumpSeek();
          promptJumpIdxRef.current = null;
        }
        // Global occurrence count + 1-based current. wantLast=true so the
        // scan will land on the last occurrence in matches[ptr]. Placeholder
        // = prefixSum[ptr+1] (count through this msg). highlight() updates
        // to the exact value after scan completes.
        onSearchMatchesChange?.(total, matches.length > 0 ? (prefixSum[ptr + 1] ?? total) : 0);
      },
      nextMatch: () => step(1),
      prevMatch: () => step(-1),
      setAnchor: () => {
        const s = scrollRef.current;
        if (!s) return;
        const { keys: ks, getItemTop: getTop } = jumpState.current;
        const idx = findCurrentScrollIndex();
        const key = ks[idx];
        const top = getTop(idx);
        searchAnchor.current =
          s.isSticky() || key === undefined ? 'bottom' : { key, rowsPast: top >= 0 ? s.getScrollTop() - top : 0 };
      },
      disarmSearch: () => {
        // Manual scroll invalidates screen-absolute positions and any pending jump.
        setPositions?.(null);
        pendingJumpRef.current = null;
        scanRequestRef.current = null;
        restoreAnchorPendingRef.current = false;
        elementPositions.current = { msgIdx: -1, positions: [] };
        promptJumpIdxRef.current = null;
      },
      warmSearchIndex: async () => {
        if (indexWarmed.current) return 0;
        const msgs = jumpState.current.messages;
        const CHUNK = 500;
        let workMs = 0;
        const wallStart = performance.now();
        for (let i = 0; i < msgs.length; i += CHUNK) {
          await sleep(0);
          const t0 = performance.now();
          const end = Math.min(i + CHUNK, msgs.length);
          for (let j = i; j < end; j++) {
            const msg = msgs[j];
            if (msg !== undefined) extractSearchText(msg);
          }
          workMs += performance.now() - t0;
        }
        const wallMs = Math.round(performance.now() - wallStart);
        logForDebugging(
          `warmSearchIndex: ${msgs.length} msgs · work=${Math.round(workMs)}ms wall=${wallMs}ms chunks=${Math.ceil(msgs.length / CHUNK)}`,
        );
        indexWarmed.current = true;
        return Math.round(workMs);
      },
    }),
    // Closures over refs + callbacks. scrollRef stable; others are
    // useCallback([]) or prop-drilled from REPL (stable).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scrollRef, extractSearchText],
  );

  // StickyTracker goes AFTER the list content. It returns null (no DOM node)
  // so order shouldn't matter for layout — but putting it first means every
  // fine-grained commit from its own scroll subscription reconciles THROUGH
  // the sibling items (React walks children in order). After the items, it's
  // a leaf reconcile. Defensive: also avoids any Yoga child-index quirks if
  // the Ink reconciler ever materializes a placeholder for null returns.
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  // Stable click/hover handlers — called with k, dispatch from a ref so
  // closure identity doesn't change per render. The per-item handler
  // closures (`e => ...`, `() => setHoveredKey(k)`) were the
  // `operationNewArrowFunction` leafs in the scroll CPU profile; their
  // cleanup was 16% of GC time (`FunctionExecutable::finalizeUnconditionally`).
  // Allocating 3 closures × 60 mounted items × 10 commits/sec during fast
  // scroll = 1800 short-lived closures/sec. With stable refs the item
  // wrapper props don't change → VirtualItem.memo bails for the ~35
  // unchanged items, only ~25 fresh items pay createElement cost.
  const handlersRef = useRef({ onItemClick, isItemExpanded, setHoveredKey });
  handlersRef.current = { onItemClick, isItemExpanded, setHoveredKey };
  const [pendingClicks] = useState(() => new Map<string, (fire: boolean) => void>());
  useEffect(
    () => () => {
      for (const cancel of Array.from(pendingClicks.values())) cancel(false);
    },
    [pendingClicks],
  );
  const onClickK = useCallback(
    (k: string, msg: RenderableMessage, cellIsBlank: boolean, isExpanded: boolean) => {
      const h = handlersRef.current;
      if (cellIsBlank || !h.onItemClick) return;
      const existing = pendingClicks.get(k);
      if (existing) {
        existing(true);
        return;
      }
      if (!isExpanded) {
        h.onItemClick(msg);
        return;
      }
      // Official 2.1.299 (#595): delay collapsing an expanded row by 250ms so
      // a double-click that starts a word selection cancels the collapse.
      const ink = Ns().get(process.stdout);
      const unsub = ink?.subscribeToSelectionChange(() => {
        if (ink.hasTextSelection()) pendingClicks.get(k)?.(false);
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const poll = () => {
        if (ink?.selection.isDragging) {
          timer = setTimeout(poll, 250);
          return;
        }
        pendingClicks.get(k)?.(true);
      };
      timer = setTimeout(poll, 250);
      pendingClicks.set(k, (fire: boolean) => {
        pendingClicks.delete(k);
        unsub?.();
        if (timer !== undefined) clearTimeout(timer);
        const cur = handlersRef.current;
        if (fire && cur.isItemExpanded?.(msg)) cur.onItemClick?.(msg);
      });
    },
    [pendingClicks],
  );
  const onEnterK = useCallback((k: string) => {
    handlersRef.current.setHoveredKey(k);
  }, []);
  const onLeaveK = useCallback((k: string) => {
    handlersRef.current.setHoveredKey(prev => (prev === k ? null : prev));
  }, []);

  // densable Ro (@207941328): per-item rendered element cache keyed by itemKey.
  // When renderItem identity is stable across scroll and hover renders,
  // unchanged mounted items reuse their previous ReactNode so VirtualItem's
  // TextHoverColorContext.Provider can bail out without re-invoking renderItem.
  const rowCacheRef = useRef<{
    renderItem: Props['renderItem'];
    rows: Map<string, { msg: RenderableMessage; row: React.ReactNode }>;
  } | null>(null);
  const prevRows = rowCacheRef.current?.renderItem === renderItem ? rowCacheRef.current.rows : undefined;
  const nextRows = new Map<string, { msg: RenderableMessage; row: React.ReactNode }>();
  rowCacheRef.current = { renderItem, rows: nextRows };

  return (
    <>
      <Box ref={spacerRef} height={topSpacer} flexShrink={0} />
      {messages.slice(start, end).map((msg, i) => {
        const idx = start + i;
        if (msg === undefined) return null;
        const k = keys[idx]!;
        const clickable = !!onItemClick && (isItemClickable?.(msg) ?? true);
        const hovered = clickable && hoveredKey === k;
        const expanded = isItemExpanded?.(msg);
        const prevEntry = prevRows?.get(k);
        const entry = prevEntry !== undefined && prevEntry.msg === msg ? prevEntry : { msg, row: renderItem(msg, idx) };
        nextRows.set(k, entry);
        return (
          <VirtualItem
            key={k}
            itemKey={k}
            msg={msg}
            measureRef={measureRef}
            expanded={expanded}
            hovered={hovered}
            clickable={clickable}
            onClickK={onClickK}
            onEnterK={onEnterK}
            onLeaveK={onLeaveK}
          >
            {entry.row}
          </VirtualItem>
        );
      })}
      {bottomSpacer > 0 && <Box height={bottomSpacer} flexShrink={0} />}
      <VirtualListLayoutPass onLayout={onLayout} />
      {trackStickyPrompt && (
        <StickyTracker
          messages={messages}
          start={start}
          end={end}
          offsets={offsets}
          getItemTop={getItemTop}
          getItemElement={getItemElement}
          scrollViewport={scrollViewport}
          releaseReveal={releaseReveal}
        />
      )}
    </>
  );
}

const NOOP_UNSUB = () => {};

/**
 * densable `Ab` — gold `x(() => subscribeLayout(onLayout), [subscribeLayout, onLayout])`.
 * `x` is useEffect. Subscribe only; do not call onLayout() this commit.
 */
function VirtualListLayoutPass({ onLayout }: { onLayout: () => void }): null {
  const { subscribeLayout } = useApp();
  useEffect(() => subscribeLayout(onLayout), [subscribeLayout, onLayout]);
  return null;
}

/**
 * Effect-only child that tracks the last user-prompt scrolled above the
 * viewport top and fires onChange when it changes.
 *
 * Rendered as a separate component (not a hook in VirtualMessageList) so it
 * can subscribe to scroll at FINER granularity than SCROLL_QUANTUM=40. The
 * list needs the coarse quantum to avoid per-wheel-tick Yoga relayouts; this
 * tracker is just a walk + comparison and can afford to run every tick. When
 * it re-renders alone, the list's reconciled output is unchanged (same props
 * from the parent's last commit) — no Yoga work. Without this split, the
 * header lags by ~one conversation turn (40 rows ≈ one prompt + response).
 *
 * firstVisible derivation: item Boxes are direct Yoga children of the
 * ScrollBox content wrapper (fragments collapse in the Ink DOM), so
 * yoga.getComputedTop is content-wrapper-relative — same coordinate space as
 * scrollTop. Compare against scrollTop + pendingDelta (the scroll TARGET —
 * scrollBy only sets pendingDelta, committed scrollTop lags). Walk backward
 * from the mount-range end; break when an item's top is above target.
 */
/**
 * 2.1.326 #138 / 2.1.328 `StickyTracker` scan helper:
 * Initializes `firstVisible = end` (not `start`!), walks backwards through
 * `[start, end)` breaking when `top < target`, then picks the nearest
 * scrolled-past user prompt above `firstVisible` (suppressed when `isSticky`
 * is true or when the prompt's `❯` row at `top + 1` is still visible).
 */
export function computeStickyPromptScan(params: {
  start: number;
  end: number;
  target: number;
  isSticky: boolean;
  getItemTop: (index: number) => number;
  getPromptText: (index: number) => string | null;
}): { firstVisible: number; firstVisibleTop: number; idx: number; text: string | null } {
  const { start, end, target, isSticky, getItemTop, getPromptText } = params;
  let firstVisible = end;
  let firstVisibleTop = -1;
  for (let i = end - 1; i >= start; i--) {
    const top = getItemTop(i);
    if (top >= 0) {
      if (top < target) break;
      firstVisibleTop = top;
    }
    firstVisible = i;
  }

  let idx = -1;
  let text: string | null = null;
  if (firstVisible > 0 && !isSticky) {
    for (let i = firstVisible - 1; i >= 0; i--) {
      const t = getPromptText(i);
      if (t === null) continue;
      // The prompt's wrapping Box top is above target (that's why it's in
      // the [0, firstVisible) range), but its ❯ is at top+1 (marginTop=1).
      // If the ❯ is at-or-below target, it's VISIBLE at viewport top —
      // showing the same text in the header would duplicate it. Skip to the
      // next-older prompt (its ❯ is definitely above).
      const top = getItemTop(i);
      if (top >= 0 && top + 1 >= target) continue;
      idx = i;
      text = t;
      break;
    }
  }
  return { firstVisible, firstVisibleTop, idx, text };
}

function StickyTracker({
  messages,
  start,
  end,
  offsets,
  getItemTop,
  getItemElement,
  scrollViewport,
  releaseReveal,
}: {
  messages: RenderableMessage[];
  start: number;
  end: number;
  offsets: ArrayLike<number>;
  getItemTop: (index: number) => number;
  getItemElement: (index: number) => DOMElement | null;
  scrollViewport: ScrollViewport;
  releaseReveal: () => void;
}): null {
  const { setStickyPrompt } = useContext(ScrollChromeContext);
  const getStickyScrollSnapshot = useCallback(() => {
    const s = scrollViewport.handle;
    if (!s) return NaN;
    const t = s.getScrollTop() + s.getPendingDelta();
    return s.isSticky() ? -1 - t : t;
  }, [scrollViewport]);
  useSyncExternalStore(scrollViewport.subscribe, getStickyScrollSnapshot);

  // Read live scroll state on every render.
  const handle = scrollViewport.handle;
  const isSticky = handle?.isSticky() ?? true;
  const target = Math.max(0, (handle?.getScrollTop() ?? 0) + (handle?.getPendingDelta() ?? 0));

  // Official 2.1.336 (#133): notify plugin ui.render sites whenever
  // view.isScrolledBack flips (re-runs site hooks only on boolean flip).
  useEffect(() => {
    notifyUiViewScrolledBack(!isSticky);
  }, [isSticky]);

  const { firstVisible, firstVisibleTop, idx, text } = computeStickyPromptScan({
    start,
    end,
    target,
    isSticky,
    getItemTop,
    getPromptText: i => {
      const msg = messages[i];
      return msg !== undefined ? stickyPromptText(msg) : null;
    },
  });

  const baseOffset = firstVisibleTop >= 0 ? firstVisibleTop - offsets[firstVisible]! : 0;
  const estimate = idx >= 0 ? Math.max(0, baseOffset + offsets[idx]!) : -1;

  // For click-jumps to items not yet mounted (user scrolled far past,
  // prompt is in the topSpacer). Click handler scrolls to the estimate
  // to mount it; this anchors by element once it appears. scrollToElement
  // defers the Yoga-position read to render time (render-node-to-output
  // reads el.yogaNode.getComputedTop() in the SAME calculateLayout pass
  // that produces scrollHeight) — no throttle race. Cap retries: a /clear
  // race could unmount the item mid-sequence.
  const pending = useRef({ idx: -1, tries: 0 });
  // Suppression state machine. The click handler arms; the onChange effect
  // consumes (armed→force) then fires-and-clears on the render AFTER that
  // (force→none). The force step poisons the dedup: after click, idx often
  // recomputes to the SAME prompt (its top is still above target), so
  // without force the last.idx===idx guard would hold 'clicked' until the
  // user crossed a prompt boundary. Previously encoded in last.idx as
  // -1/-2/-3 which overlapped with real indices — too clever.
  type Suppress = 'none' | 'armed' | 'force';
  const suppress = useRef<Suppress>('none');
  // densable jpw StickyTracker: dedup on idx only (`v.current===f`).
  // estimate shifts every scroll tick — must NOT be in the dedup key.
  const lastIdx = useRef(-1);

  // densable 2.1.234 gold (SEA gold-layout-js-0 / jpw):
  //   if (pending) return; armed→force return; force flag;
  //   if (!force && lastIdx===idx) return; lastIdx=idx;
  //   if (text==null) set(null); else set({text,scrollTo→clicked+armed})
  // No miss hysteresis / mid-list hold / lastStickyText — official stays
  // stable via idx early-return even when pad is coupled to sticky!=null.
  useEffect(() => {
    if (pending.current.idx >= 0) return;
    if (suppress.current === 'armed') {
      suppress.current = 'force';
      return;
    }
    const force = suppress.current === 'force';
    suppress.current = 'none';
    if (!force && lastIdx.current === idx) return;
    lastIdx.current = idx;

    if (text === null || idx < 0) {
      setStickyPrompt(null);
      return;
    }

    // First paragraph only (split on blank line) — a prompt like
    // "still seeing bugs:\n\n1. foo\n2. bar" previews as just the
    // lead-in. trimStart so a leading blank line (queued_command mid-
    // turn messages sometimes have one) doesn't find paraEnd at 0.
    const trimmed = text.trimStart();
    const paraEnd = trimmed.search(/\n\s*\n/);
    const collapsed = (paraEnd >= 0 ? trimmed.slice(0, paraEnd) : trimmed)
      .slice(0, STICKY_TEXT_CAP)
      .replace(/\s+/g, ' ')
      .trim();
    if (collapsed === '') {
      setStickyPrompt(null);
      return;
    }

    const capturedIdx = idx;
    const capturedEstimate = estimate;
    setStickyPrompt({
      text: collapsed,
      scrollTo: () => {
        // densable: T(); a("clicked"); b="armed"; scrollToElement / estimate
        releaseReveal();
        setStickyPrompt('clicked');
        suppress.current = 'armed';
        const el = getItemElement(capturedIdx);
        const h = scrollViewport.handle;
        if (el) {
          h?.scrollToElement(el, 1);
        } else {
          h?.scrollTo(capturedEstimate);
          pending.current = { idx: capturedIdx, tries: 0 };
        }
      },
    });
    // No deps — densable jpw runs every render; idx/suppress refs gate work.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  // Correction: for click-jumps to unmounted items. Click handler scrolled
  // to the estimate; this re-anchors by element once the item appears.
  // scrollToElement defers the Yoga read to paint time — deterministic.
  // SECOND so it clears pending AFTER the onChange gate above has seen it.
  useEffect(() => {
    if (pending.current.idx < 0) return;
    const el = getItemElement(pending.current.idx);
    if (el) {
      scrollViewport.handle?.scrollToElement(el, 1);
      pending.current = { idx: -1, tries: 0 };
    } else if (++pending.current.tries > 5) {
      pending.current = { idx: -1, tries: 0 };
    }
  });

  return null;
}

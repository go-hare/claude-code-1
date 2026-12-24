import chalk from 'chalk';
import figures from 'figures';
import React, {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  Ansi,
  Box,
  ClockContext,
  StatusIcon,
  Text,
  type TextProps,
  stringWidth,
  useApp,
  useDeclaredCursor,
  useTerminalSize,
  type ClickEvent,
  type DOMElement,
  type MouseActionEvent,
  type PasteEvent,
  type KeyboardEvent,
  type WheelEvent,
  hitTest,
  isInSigcontResumeGrace,
  isMultiCharTextEvent,
  useHoverTracked,
  useInputNow,
  AccessibilityContext,
  announceForScreenReader,
  useFocusReclaim,
  useOptionalKeybindingContext,
} from '@anthropic/ink';
import { getGlobalConfig } from '../../utils/config.js';
import { getPlatform } from '../../utils/platform.js';
import { useIsInsideModal, useModalOrTerminalSize } from '../../context/modalContext.js';
import {
  AbovePromptLeftoverContext,
  LeftoverModalHostContext,
  leftoverChromeLatch,
  leftoverCompactVerticalColumnWidth,
  leftoverChromeQ,
  leftoverChromeWalkParents,
  leftoverFHostHeight,
  leftoverInnerOverflowHint,
  leftoverInnerWindow,
  leftoverLatchRows,
  leftoverListVisibleCount,
  leftoverSelectVisibleCount,
  leftoverDollarTt,
  leftoverDollarTtLayout,
  leftoverGhOn,
  leftoverGhLine,
  leftoverSelectArrowOn,
  leftoverSelectIsLo,
  leftoverGxtHeight,
  leftoverGxtClearHover,
  leftoverGxtPaintBar,
  leftoverGxtShowTrack,
  leftoverThumbColor,
  leftoverThumbPointerOn,
  leftoverArrowUpOn,
  leftoverArrowDownOn,
  leftoverWheelOn,
  leftoverFttWheelOn,
  leftoverFttHitMiss,
  leftoverFttStopImmediate,
  leftoverJeDropsClick,
  leftoverJePressEnabled,
  leftoverMoreRowLines,
  leftoverOverflowHint,
  leftoverChildRows,
  leftoverHeadingOccupiesLine,
  leftoverLineCount,
  leftoverNavigableCount,
  leftoverIheWindowValue,
  leftoverBindAcceptOn,
  leftoverScreenReaderRadio,
  leftoverScrollbarHidden,
  leftoverBgOn,
  leftoverScreenReaderEatKey,
  leftoverG5DrawLabels,
  leftoverG5Index,
  leftoverG5Headings,
  leftoverG5Prompt,
  leftoverG5Dze,
  leftoverG5HaSelect,
  leftoverG5Refuse,
  leftoverG5ShowPrompt,
  leftoverG5Digit,
  leftoverG5ParseIndex,
  leftoverG5Invalid,
  leftoverG5Disabled,
  leftoverG5EmptyInput,
  leftoverG5SubmitKind,
  leftoverG5FocusTyped,
  leftoverG5PromptCursorOn,
  leftoverG5PromptColumn,
  leftoverPnFits,
  leftoverPnPin,
  leftoverPnCursorInView,
  leftoverPnSpareLines,
  leftoverPnScrollOn,
  leftoverPnBarVisible,
  leftoverWindowStartLine,
  leftoverLineToNav,
  leftoverMarkerLines,
  leftoverPnWindow,
  leftoverRowClip,
  leftoverIheHoverOn,
  leftoverIheHoverClear,
  LeftoverIheWindowContext,
  leftoverOwedRows,
  leftoverScrollbarPointer,
  leftoverScrollThumb,
  LEFTOVER_FE_CLICK_MS,
  LEFTOVER_FE_REPEAT_INITIAL_MS,
  LEFTOVER_FE_REPEAT_MS,
  leftoverNnFacts,
  leftoverNnDtWidth,
  leftoverNnFromOptions,
  leftoverNnIconWidth,
  leftoverNnItemLines,
  leftoverNnLiveWidth,
  leftoverVmnRn,
  LeftoverNnDtContext,
  useLeftoverChromeClaim,
  type LeftoverScrollGrab,
} from '../FullscreenLayout.js';
import { count } from '../../utils/array.js';
import type { PastedContent } from '../../utils/config.js';
import type { ImageDimensions } from '../../utils/imageResizer.js';
import { truncateToWidth } from '../../utils/truncate.js';
import { SelectInputOption } from './select-input-option.js';
import { SelectOption, SelectZiOption } from './select-option.js';
import type { OptionWithDescription } from './types.js';
import {
  isMetaShortcutBound,
  isSinglePrintableChar,
  isWithinSigcontGraceWindow,
  useSelectInput,
} from './use-select-input.js';
import { useSelectState } from './use-select-state.js';
import { useShouldDropWheel, useStrayClickGuard } from './use-stray-click.js';

const noopSubscribe = (): (() => void) => () => {};
const emptyLayoutSnapshot = (): string => '';

// Extract text content from ReactNode for width calculation
function getTextContent(node: ReactNode): string {
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (!node) return '';
  if (Array.isArray(node)) return node.map(getTextContent).join('');
  if (React.isValidElement<{ children?: ReactNode }>(node)) {
    return getTextContent(node.props.children);
  }
  return '';
}

/** densable inner `kTt` — je dropsClick value context. */
const LeftoverJeDropsContext = createContext<(event: ClickEvent) => boolean>(() => false);

/** densable inner `VDe` — consume ihe identity for GXt hover. */
function LeftoverIheHoverTrack({
  hoverTracked,
  children,
}: {
  hoverTracked: boolean;
  children: (hovered: boolean, setHovered: (on: boolean) => void) => React.ReactNode;
}): React.ReactNode {
  const current = useContext(LeftoverIheWindowContext);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  if (leftoverIheHoverClear(hoveredId, current)) setHoveredId(null);
  if (leftoverGxtClearHover(hoveredId !== null, hoverTracked)) setHoveredId(null);
  const hovered = leftoverIheHoverOn(hoveredId, current);
  const setHovered = (on: boolean) => setHoveredId(on ? current : null);
  return children(hovered, setHovered);
}

/** densable inner `oo` GXt + spareLines `le` + je placement. */
const LEFTOVER_SCROLLBAR_ARROWS_MIN = 5;
const POINTER_CLICK_TOLERANCE = 1;

function withinPointerTolerance(start: { col: number; row: number }, end: { col: number; row: number }): boolean {
  return (
    Math.abs(end.col - start.col) <= POINTER_CLICK_TOLERANCE && Math.abs(end.row - start.row) <= POINTER_CLICK_TOLERANCE
  );
}

/**
 * Official 2.1.348 (#430): resolve which option should open its note field when
 * the user presses Tab in screen reader mode. Prefers a valid typed option
 * number (`1..N`); otherwise falls back to the currently focused option.
 */
export function resolveScreenReaderTabNoteTarget<T>(
  options: readonly OptionWithDescription<T>[],
  typed: string,
  focusedValue: T | undefined,
): OptionWithDescription<T> | undefined {
  const items = options.filter(opt => opt.heading !== true);
  if (items.length === 0) return undefined;
  const parsedIdx = leftoverG5ParseIndex(typed, items.length);
  if (parsedIdx !== null) {
    return items[parsedIdx];
  }
  if (focusedValue !== undefined) {
    return items.find(opt => opt.value === focusedValue);
  }
  return items[0];
}

export function hasPastePayload(event: PasteEvent, canPaste?: () => boolean): boolean {
  if (event.defaultPrevented) return false;
  const text = event.rawEndedWithFocusTail ? event.text.replace(/\[[IO]$/, '') : event.text;
  const platform = getPlatform();
  const isClipboardImagePaste = event.rawEmpty && (platform === 'macos' || platform === 'wsl');
  return (text !== '' || isClipboardImagePaste) && canPaste?.() !== false;
}

export function usePasteFromOtherRows<T>({
  options,
  focusedValue,
  focusOption,
  canPaste,
}: {
  options: OptionWithDescription<T>[];
  focusedValue: T | undefined;
  focusOption: (value: T | undefined) => void;
  canPaste?: () => boolean;
}): ((event: PasteEvent) => void) | undefined {
  const { dispatchPasteEvent } = useApp();
  const [pendingPastes, setPendingPastes] = useState<string[]>([]);
  const target = options.find(
    (opt): opt is Extract<OptionWithDescription<T>, { type: 'input' }> =>
      opt.type === 'input' && opt.takesPasteFromOtherRows === true && opt.disabled !== true,
  );
  const isTargetFocused = target !== undefined && focusedValue === target.value;

  useEffect(() => {
    if (pendingPastes.length === 0) return;
    setPendingPastes([]);
    if (isTargetFocused && dispatchPasteEvent) {
      for (const text of pendingPastes) {
        dispatchPasteEvent(text);
      }
    }
  }, [pendingPastes, isTargetFocused, dispatchPasteEvent]);

  if (!target) return undefined;
  return (event: PasteEvent) => {
    if (focusedValue === target.value || !hasPastePayload(event, canPaste)) return;
    event.preventDefault();
    setPendingPastes(prev => [...prev, event.text]);
    focusOption(target.value);
  };
}

export function LeftoverScrollbar({
  offset,
  visible,
  total,
  height,
  arrows,
  screenReader,
  onScrollTo,
  onScrollBy,
}: {
  offset: number;
  visible: number;
  total: number;
  height?: number;
  arrows: boolean;
  screenReader: boolean;
  onScrollTo?: (offset: number) => void;
  onScrollBy?: (delta: number) => void;
}): React.ReactNode {
  const grabRef = useRef<LeftoverScrollGrab | null>(null);
  const jumpRef = useRef<{ col: number; row: number } | null>(null);
  const [thumbHover, setThumbHover] = useState(false);
  const [dragging, setDragging] = useState(false);
  const trackH = height === undefined ? visible : height;
  const hidden = leftoverScrollbarHidden(screenReader) || total <= visible || trackH < 1;
  if (hidden) return null;
  const showArrows = arrows && trackH >= LEFTOVER_SCROLLBAR_ARROWS_MIN;
  const innerH = showArrows ? trackH - 2 : trackH;
  const { top, size } = leftoverScrollThumb(offset, visible, total, innerH);
  const below = innerH - top - size;
  const pipe = (n: number) => (n > 0 ? Array.from({ length: n }, () => figures.lineVertical).join('\n') : '');
  const thumb = Array.from({ length: size }, () => figures.squareSmallFilled).join('\n');
  const thumbColor = leftoverThumbColor(thumbHover, dragging);
  const pointerOn = leftoverThumbPointerOn(onScrollTo !== undefined, dragging);
  return (
    <Box flexDirection="column" flexShrink={0}>
      {showArrows ? (
        <FePress
          repeat
          hitSlop={{ left: 1, right: 1 }}
          onPress={onScrollBy && leftoverArrowUpOn(offset) ? () => onScrollBy(-1) : undefined}
        >
          {figures.arrowUp}
        </FePress>
      ) : null}
      <Box
        flexDirection="column"
        flexShrink={0}
        hitSlop={{ left: 1, right: 1 }}
        onMouseEnter={onScrollTo ? () => setThumbHover(true) : undefined}
        onMouseLeave={onScrollTo ? () => setThumbHover(false) : undefined}
        onPointer={
          pointerOn
            ? (event: MouseActionEvent) => {
                if (event.type === 'mousedown' && event.button === 0) {
                  setDragging(true);
                  const onThumb = event.localRow >= top && event.localRow < top + size;
                  if (!onThumb) {
                    jumpRef.current = { col: event.col, row: event.row };
                    grabRef.current = {
                      trackRow: event.row - event.localRow,
                      visible,
                      total,
                      height: innerH,
                      grab: Math.floor(size / 2),
                      asked: offset,
                    };
                    return;
                  }
                  jumpRef.current = null;
                } else if (event.type === 'mousedrag') {
                  if (jumpRef.current !== null) {
                    if (Math.abs(event.row - jumpRef.current.row) <= POINTER_CLICK_TOLERANCE) {
                      return;
                    }
                    jumpRef.current = null;
                  }
                } else if (event.type === 'mouseup') {
                  setDragging(false);
                  const pendingJump = jumpRef.current;
                  jumpRef.current = null;
                  if (pendingJump !== null && withinPointerTolerance(pendingJump, event)) {
                    const jumped = leftoverScrollbarPointer(
                      { ...event, type: 'mousedown', button: 0 } as MouseActionEvent,
                      { top, size },
                      { visible, total, height: innerH, offset },
                      null,
                    );
                    grabRef.current = null;
                    if (jumped.scrollTo !== undefined) onScrollTo?.(jumped.scrollTo);
                    return;
                  }
                }
                const next = leftoverScrollbarPointer(
                  event,
                  { top, size },
                  { visible, total, height: innerH, offset },
                  grabRef.current,
                );
                grabRef.current = next.grab;
                if (next.scrollTo !== undefined) onScrollTo?.(next.scrollTo);
              }
            : undefined
        }
      >
        {top > 0 ? <Text dimColor>{pipe(top)}</Text> : null}
        <Text color={thumbColor}>{thumb}</Text>
        {below > 0 ? <Text dimColor>{pipe(below)}</Text> : null}
      </Box>
      {showArrows ? (
        <FePress
          repeat
          hitSlop={{ left: 1, right: 1 }}
          onPress={onScrollBy && leftoverArrowDownOn(offset, visible, total) ? () => onScrollBy(1) : undefined}
        >
          {figures.arrowDown}
        </FePress>
      ) : null}
    </Box>
  );
}

/**
 * densable `fe` — click is `onClick` unless `repeat`, which is `onPointer`
 * down/up. Repeat re-fires `onPress` on `Vn` after `zn`.
 */
export function FePress({
  children,
  paddingX = 0,
  hitSlop,
  onPress,
  repeat = false,
}: {
  children: string;
  paddingX?: number;
  hitSlop?: import('@anthropic/ink').HitSlop;
  onPress?: () => void;
  repeat?: boolean;
}): React.ReactNode {
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [repeatRow, setRepeatRow] = useState<number | null>(null);
  const holdRef = useRef<{ col: number; row: number; hasActed: boolean } | null>(null);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const repeatTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startHold = (col: number, row: number) => {
    holdRef.current = { col, row, hasActed: false };
    setPressed(true);
    setRepeatRow(row);
  };
  useEffect(() => {
    return () => {
      if (clickTimer.current) clearTimeout(clickTimer.current);
      if (repeatTimer.current) clearTimeout(repeatTimer.current);
    };
  }, []);
  const armed = onPress !== undefined;
  useEffect(() => {
    if (armed) return;
    holdRef.current = null;
    if (hovered) setHovered(false);
    if (pressed) setPressed(false);
    if (repeatRow !== null) setRepeatRow(null);
  }, [armed, hovered, pressed, repeatRow]);
  useEffect(() => {
    if (repeatRow === null || !armed) return;
    const tick = () => {
      if (holdRef.current) holdRef.current.hasActed = true;
      onPress?.();
      repeatTimer.current = setTimeout(tick, LEFTOVER_FE_REPEAT_MS);
    };
    repeatTimer.current = setTimeout(tick, LEFTOVER_FE_REPEAT_INITIAL_MS);
    return () => {
      if (repeatTimer.current) clearTimeout(repeatTimer.current);
    };
  }, [repeatRow, armed, onPress]);
  const onClick = (event: ClickEvent) => {
    event.stopImmediatePropagation();
    if (clickTimer.current !== null) return;
    event.endClickChain();
    setPressed(true);
    clickTimer.current = setTimeout(() => {
      clickTimer.current = null;
      setPressed(false);
      onPress?.();
    }, LEFTOVER_FE_CLICK_MS);
  };
  const onPointer = (event: MouseActionEvent) => {
    if (event.type === 'mousedown' && event.button === 0) {
      startHold(event.col, event.row);
    } else if (event.type === 'mouseup') {
      const hold = holdRef.current;
      holdRef.current = null;
      setPressed(false);
      setRepeatRow(null);
      if (hold !== null && !hold.hasActed && withinPointerTolerance(hold, event)) {
        onPress?.();
      }
    }
  };
  // densable `she(o="tint")` — `me.level===0?"inverse":o`. Gold `$R` is
  // `userMessageBackground`. Inverse hover flips only the first glyph.
  const inverseStyle = chalk.level === 0;
  const backgroundColor = inverseStyle ? undefined : pressed ? 'text' : hovered ? 'userMessageBackground' : undefined;
  const [firstGlyph = '', ...restGlyphs] = children;
  return (
    <Box
      flexShrink={1}
      alignSelf="flex-start"
      paddingX={paddingX}
      hitSlop={hitSlop}
      backgroundColor={backgroundColor}
      onClick={armed && !repeat ? onClick : undefined}
      onPointer={armed && repeat ? onPointer : undefined}
      onMouseEnter={armed ? () => setHovered(true) : undefined}
      onMouseLeave={armed ? () => setHovered(false) : undefined}
      hoverFollowsPaint={armed}
      noSelect
    >
      <Text
        color={pressed && !inverseStyle ? 'inverseText' : undefined}
        dimColor={!pressed}
        inverse={pressed && inverseStyle}
        wrap="truncate-end"
      >
        {hovered && !pressed && inverseStyle ? (
          <>
            <Text inverse>{firstGlyph}</Text>
            {restGlyphs.join('')}
          </>
        ) : (
          children
        )}
      </Text>
    </Box>
  );
}

/**
 * densable `$e` `Xe()?g5:Qi` — screen-reader radio is g5, not leftoverListFrame / FTt / leftover Lo.
 */
function leftoverXeFrame({
  hostRef,
  onKeyDown,
  onPaste,
  emptyMessage,
  optionCount,
  g5Prompt,
  g5CursorActive,
  g5ShowPrompt = true,
  children,
}: {
  hostRef: React.RefObject<DOMElement | null>;
  onKeyDown?: (event: KeyboardEvent) => void;
  onPaste?: (event: PasteEvent) => void;
  emptyMessage?: React.ReactNode;
  optionCount: number;
  g5Prompt?: string;
  g5CursorActive?: boolean;
  g5ShowPrompt?: boolean;
  children?: React.ReactNode;
}): React.ReactNode {
  useFocusReclaim(hostRef, true);
  const g5CursorRef = useDeclaredCursor({
    line: 0,
    column: leftoverG5PromptColumn(g5Prompt ?? ''),
    active: Boolean(g5Prompt && g5CursorActive),
  });
  return (
    <Box ref={hostRef} flexDirection="column" tabIndex={0} onKeyDown={onKeyDown} onPaste={onPaste}>
      {optionCount === 0 ? emptyMessage != null ? <Text dimColor>{emptyMessage}</Text> : null : children}
      {g5ShowPrompt && g5Prompt ? (
        <Box ref={g5CursorRef}>
          <Text dimColor>{g5Prompt}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

function leftoverListFrame({
  hostRef,
  moreRowLines,
  scrollBar,
  gxtHeight,
  spare,
  aboveCount,
  belowCount,
  innerHint,
  onJePress,
  emptyMessage,
  optionCount,
  offset,
  visible,
  total,
  onScrollTo,
  onScrollBy,
  jeDropsRef,
  now,
  wheelOn,
  shouldDropWheel,
  scrollViewport,
  onKeyDown,
  onPaste,
  windowStart,
  focusOn,
  screenReader,
  nnDt,
  hiddenBelow,
  fttInner,
  children,
}: {
  hostRef: React.RefObject<DOMElement | null>;
  nnDt: Set<DOMElement>;
  moreRowLines: boolean;
  scrollBar: boolean;
  gxtHeight: number;
  spare: number;
  aboveCount: number;
  belowCount: number;
  innerHint: 'none' | 'glyph' | 'count' | undefined;
  onJePress?: (direction: number) => (event: ClickEvent) => void;
  emptyMessage?: React.ReactNode;
  optionCount: number;
  offset: number;
  visible: number;
  total: number;
  onScrollTo: (offset: number) => void;
  onScrollBy: (delta: number) => void;
  jeDropsRef: React.RefObject<{ at: number; row: number } | null>;
  now: () => number;
  wheelOn: boolean;
  shouldDropWheel: () => boolean;
  scrollViewport: (delta: number) => boolean;
  onKeyDown?: (event: KeyboardEvent) => void;
  onPaste?: (event: PasteEvent) => void;
  windowStart: number;
  focusOn: boolean;
  screenReader: boolean;
  hiddenBelow?: React.ReactNode;
  /** densable `$e` `FTt` — wheel ref is inner `ihe`, not the key host. */
  fttInner?: boolean;
  children: React.ReactNode;
}): React.ReactNode {
  // densable leftover Select `visibleCount===void 0` → `Lo`; else `oo`.
  // `$e` `wt` is leftoverDollarWt (`fttInner`). leftover Lo host is leftoverLoFrame.
  // The frames own hooks, so mount them as components rather than calling them.
  if (fttInner) {
    return React.createElement(leftoverDollarWt, {
      hostRef,
      nnDt,
      emptyMessage,
      optionCount,
      windowStart,
      hiddenBelow,
      wheelOn,
      shouldDropWheel,
      scrollViewport,
      focusOn,
      onKeyDown,
      onPaste,
      children,
    });
  }
  return React.createElement(leftoverLoFrame, {
    hostRef,
    moreRowLines,
    scrollBar,
    gxtHeight,
    spare,
    aboveCount,
    belowCount,
    innerHint,
    onJePress,
    emptyMessage,
    optionCount,
    offset,
    visible,
    total,
    onScrollTo,
    onScrollBy,
    jeDropsRef,
    now,
    wheelOn,
    shouldDropWheel,
    scrollViewport,
    onKeyDown,
    onPaste,
    windowStart,
    focusOn,
    screenReader,
    nnDt,
    children,
  });
}

/** densable `$e` `wt` — ihe + hiddenBelow. leftover Lo je/spare/GXt stay off. */
function leftoverDollarWt({
  hostRef,
  nnDt,
  emptyMessage,
  optionCount,
  windowStart,
  hiddenBelow,
  wheelOn,
  shouldDropWheel,
  scrollViewport,
  focusOn,
  onKeyDown,
  onPaste,
  children,
}: {
  hostRef: React.RefObject<DOMElement | null>;
  nnDt: Set<DOMElement>;
  emptyMessage?: React.ReactNode;
  optionCount: number;
  windowStart: number;
  hiddenBelow?: React.ReactNode;
  wheelOn: boolean;
  shouldDropWheel: () => boolean;
  scrollViewport: (delta: number) => boolean;
  focusOn: boolean;
  onKeyDown?: (event: KeyboardEvent) => void;
  onPaste?: (event: PasteEvent) => void;
  children: React.ReactNode;
}): React.ReactNode {
  useFocusReclaim(hostRef, focusOn);
  const fttRef = useRef<DOMElement | null>(null);
  const leftoverIheValue = leftoverIheWindowValue(
    windowStart,
    React.Children.toArray(children)
      .map(child => (React.isValidElement(child) ? String(child.key ?? '') : ''))
      .join(),
  );
  const leftoverFttWheel = wheelOn
    ? (event: WheelEvent) => {
        if (event.deltaY === 0 || shouldDropWheel()) return;
        const host = fttRef.current;
        const hit =
          host !== null && event.col !== undefined && event.row !== undefined
            ? hitTest(host, event.col, event.row)
            : undefined;
        if (leftoverFttHitMiss(host, event.col, event.row, hit)) return;
        if (leftoverFttStopImmediate(scrollViewport(event.deltaY > 0 ? 1 : -1))) {
          event.stopImmediatePropagation();
        }
      }
    : undefined;
  return (
    <LeftoverIheWindowContext value={leftoverIheValue}>
      <LeftoverNnDtContext value={nnDt}>
        <Box ref={hostRef} flexDirection="column" alignItems="stretch" onKeyDown={onKeyDown} onPaste={onPaste}>
          {optionCount === 0 ? (
            emptyMessage != null ? (
              <Text dimColor>{emptyMessage}</Text>
            ) : null
          ) : (
            <>
              <Box ref={fttRef} flexDirection="column" onWheel={leftoverFttWheel}>
                {children}
              </Box>
              {hiddenBelow ?? null}
            </>
          )}
        </Box>
      </LeftoverNnDtContext>
    </LeftoverIheWindowContext>
  );
}

/** densable leftover `Lo` → `oo` — je/spare/GXt. `$e` never enters. */
function leftoverLoFrame({
  hostRef,
  moreRowLines,
  scrollBar,
  gxtHeight,
  spare,
  aboveCount,
  belowCount,
  innerHint,
  onJePress,
  emptyMessage,
  optionCount,
  offset,
  visible,
  total,
  onScrollTo,
  onScrollBy,
  jeDropsRef,
  now,
  wheelOn,
  shouldDropWheel,
  scrollViewport,
  onKeyDown,
  onPaste,
  windowStart,
  focusOn,
  screenReader,
  nnDt,
  children,
}: {
  hostRef: React.RefObject<DOMElement | null>;
  nnDt: Set<DOMElement>;
  moreRowLines: boolean;
  scrollBar: boolean;
  gxtHeight: number;
  spare: number;
  aboveCount: number;
  belowCount: number;
  innerHint: 'none' | 'glyph' | 'count' | undefined;
  onJePress?: (direction: number) => (event: ClickEvent) => void;
  emptyMessage?: React.ReactNode;
  optionCount: number;
  offset: number;
  visible: number;
  total: number;
  onScrollTo: (offset: number) => void;
  onScrollBy: (delta: number) => void;
  jeDropsRef: React.RefObject<{ at: number; row: number } | null>;
  now: () => number;
  wheelOn: boolean;
  shouldDropWheel: () => boolean;
  scrollViewport: (delta: number) => boolean;
  onKeyDown?: (event: KeyboardEvent) => void;
  onPaste?: (event: PasteEvent) => void;
  windowStart: number;
  focusOn: boolean;
  screenReader: boolean;
  children: React.ReactNode;
}): React.ReactNode {
  const hoverTracked = useHoverTracked();
  useFocusReclaim(hostRef, focusOn);
  const dropsClick = (event: ClickEvent) => leftoverJeDropsClick(jeDropsRef.current, event.row, now());
  const leftoverIheValue = leftoverIheWindowValue(
    windowStart,
    React.Children.toArray(children)
      .map(child => (React.isValidElement(child) ? String(child.key ?? '') : ''))
      .join(),
  );
  const leftoverFttWheel = wheelOn
    ? (event: WheelEvent) => {
        if (event.deltaY === 0 || shouldDropWheel()) return;
        const host = hostRef.current;
        const hit =
          host !== null && event.col !== undefined && event.row !== undefined
            ? hitTest(host, event.col, event.row)
            : undefined;
        if (leftoverFttHitMiss(host, event.col, event.row, hit)) return;
        if (leftoverFttStopImmediate(scrollViewport(event.deltaY > 0 ? 1 : -1))) {
          event.stopImmediatePropagation();
        }
      }
    : undefined;
  const wrap = (node: React.ReactNode) => (
    <LeftoverIheWindowContext value={leftoverIheValue}>
      <LeftoverNnDtContext value={nnDt}>
        <LeftoverJeDropsContext value={dropsClick}>
          <Box
            ref={hostRef}
            flexDirection="column"
            tabIndex={0}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onWheel={leftoverFttWheel}
          >
            {node}
          </Box>
        </LeftoverJeDropsContext>
      </LeftoverNnDtContext>
    </LeftoverIheWindowContext>
  );
  const spareBox = spare > 0 ? <Box flexShrink={0} height={spare} /> : null;
  const above =
    innerHint === 'count' ? <LeftoverCountHint direction="above" count={aboveCount} onPress={onJePress?.(-1)} /> : null;
  const below =
    innerHint === 'count' ? <LeftoverCountHint direction="below" count={belowCount} onPress={onJePress?.(1)} /> : null;
  const body = (
    <>
      {children}
      {spareBox}
    </>
  );
  if (optionCount === 0) {
    return wrap(emptyMessage != null ? <Text dimColor>{emptyMessage}</Text> : null);
  }
  if (!scrollBar) {
    return wrap(
      <>
        {above}
        {body}
        {below}
      </>,
    );
  }
  const overflows = total > visible;
  const height = leftoverGxtHeight(moreRowLines, gxtHeight);
  const showTrack = leftoverGxtShowTrack(hoverTracked, overflows);
  const gxt = (hovered: boolean, setHovered: (on: boolean) => void) => {
    const paintBar = leftoverGxtPaintBar(hoverTracked, hovered, overflows);
    const bar = showTrack ? (
      paintBar ? (
        <LeftoverScrollbar
          offset={offset}
          visible={visible}
          total={total}
          height={height}
          arrows={moreRowLines}
          screenReader={screenReader}
          onScrollTo={onScrollTo}
          onScrollBy={onScrollBy}
        />
      ) : (
        <Box width={1} flexShrink={0} />
      )
    ) : null;
    return (
      <Box
        flexDirection="row"
        gap={1}
        height={height}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        <Box flexDirection="column" flexGrow={1}>
          {moreRowLines ? (
            <>
              {above}
              {body}
              {below}
            </>
          ) : (
            body
          )}
        </Box>
        {bar}
      </Box>
    );
  };
  if (moreRowLines) {
    return wrap(<LeftoverIheHoverTrack hoverTracked={hoverTracked}>{gxt}</LeftoverIheHoverTrack>);
  }
  return wrap(
    <LeftoverIheHoverTrack hoverTracked={hoverTracked}>
      {(hovered, setHovered) => (
        <>
          {above}
          {gxt(hovered, setHovered)}
          {below}
        </>
      )}
    </LeftoverIheHoverTrack>,
  );
}

/** densable inner `oo` `je` — `{↑|↓} N more` when overflowHint is count. */
function LeftoverCountHint({
  direction,
  count,
  onPress,
}: {
  direction: 'above' | 'below';
  count: number;
  onPress?: (event: ClickEvent) => void;
}): React.ReactNode {
  const dropsClick = useContext(LeftoverJeDropsContext);
  if (count <= 0) return null;
  const glyph = direction === 'above' ? figures.arrowUp : figures.arrowDown;
  const label = `${glyph} ${count} more`;
  return (
    <Box
      paddingLeft={1}
      onClick={(event: ClickEvent) => {
        if (dropsClick(event)) {
          event.dropAsStray();
          return;
        }
        event.stopImmediatePropagation();
        event.endClickChain();
        onPress?.(event);
      }}
    >
      {onPress ? (
        <Box paddingX={1}>
          <Text dimColor>{label}</Text>
        </Box>
      ) : (
        <Text dimColor>{label}</Text>
      )}
    </Box>
  );
}

export type { OptionWithDescription } from './types.js';

export type SelectProps<T> = {
  /**
   * When disabled, user input is ignored.
   *
   * @default false
   */
  readonly isDisabled?: boolean;

  /**
   * When true, prevents selection on Enter but allows scrolling.
   *
   * @default false
   */
  readonly disableSelection?: boolean;

  /**
   * Official 2.1.305 (#1053): when true, printable keys do not trigger numeric
   * or letter shortcuts, and when `declineValue` is set, typing a printable key
   * moves focus to `declineValue` instead of accepting.
   *
   * @default false
   */
  readonly disablePrintableKeybindings?: boolean;

  /**
   * Official 2.1.305 (#1053): option value to focus when a printable key is
   * pressed while `disablePrintableKeybindings` is true.
   */
  readonly declineValue?: T;

  /**
   * densable g5 `refuseInput` — `I?.()` aborts return / arrows / digits.
   */
  readonly refuseInput?: () => boolean;

  /**
   * Official 2.1.337 (#343) `chunk-468v55tr.js` (`armAfterMs`): only delay
   * accepting input on mount when explicitly requested (default `undefined` =
   * accept immediately so menus/dialogs never drop early keypresses).
   */
  readonly armAfterMs?: number;

  /**
   * densable g5 `hidePromptWhileDisabled` — `xt=!C&&!(S&&q)`.
   *
   * @default false
   */
  readonly hidePromptWhileDisabled?: boolean;

  /**
   * densable g5 `DZe` — screen-reader arrow nav (`tengu_ax_sr_arrow_nav`).
   *
   * @default false
   */
  readonly arrowNav?: boolean;

  /**
   * When true, hides the numeric indexes next to each option.
   *
   * @default false
   */
  readonly hideIndexes?: boolean;

  /**
   * Number of visible options.
   *
   * @default 5
   */
  readonly visibleOptionCount?: number;

  /**
   * densable Lo `o.overflowHint` — passed into leftover overflowHint G.
   */
  readonly overflowHint?: 'none' | 'glyph' | 'count';

  /**
   * densable inner oo `scrollBar` — default ON (`W=!0`).
   */
  readonly scrollBar?: boolean;

  /**
   * densable inner oo `onDisabledRowClick`.
   */
  readonly onDisabledRowClick?: (index: number) => void;

  /**
   * densable inner oo `emptyMessage`.
   */
  readonly emptyMessage?: ReactNode;

  /**
   * densable `$e` `hiddenBelowUnit` — `gh` sibling under `FTt`.
   */
  readonly hiddenBelowUnit?: string;

  /**
   * densable `$e` `hoverStyle` — `she` / `Zi` / `t7`.
   */
  readonly hoverStyle?: 'tint' | 'inverse' | 'pointer' | 'none';

  /**
   * densable `$e` `pointerWhileDisabled` — keep onClick when disabled.
   */
  readonly pointerWhileDisabled?: boolean;

  /**
   * Highlight text in option labels.
   */
  readonly highlightText?: string;

  /**
   * Options.
   */
  readonly options: OptionWithDescription<T>[];

  /**
   * Optional full option set used to stabilize two-column label width across filtering.
   */
  readonly columnSizingOptions?: OptionWithDescription<T>[];

  /**
   * Extra horizontal chrome columns subtracted from SelectInputOption width.
   */
  readonly inputChromeWidth?: number;

  /**
   * Default value.
   */
  readonly defaultValue?: T;

  /**
   * densable `$e` `ki` `selectedValue` — controlled (`a!==void 0?a:I`).
   */
  readonly selectedValue?: T;

  /**
   * Callback when cancel is pressed.
   */
  readonly onCancel?: () => void;

  /**
   * Callback when selected option changes.
   */
  readonly onChange?: (value: T) => void;

  /**
   * Callback when focused option changes.
   * Note: This is for one-way notification only. Avoid combining with focusValue
   * for bidirectional sync, as this can cause feedback loops.
   */
  readonly onFocus?: (value: T) => void;

  /**
   * Initial value to focus. This is used to set focus when the component mounts.
   */
  readonly defaultFocusValue?: T;

  /**
   * Layout of the options.
   * - `compact` (default) tries to use one line per option
   * - `expanded` uses multiple lines and an empty line between options
   * - `compact-vertical` uses compact index formatting with descriptions below labels
   */
  readonly layout?: 'compact' | 'expanded' | 'compact-vertical';

  /**
   * When true, descriptions are rendered inline after the label instead of
   * in a separate column. Use this for short descriptions like hints.
   *
   * @default false
   */
  readonly inlineDescriptions?: boolean;

  /**
   * Callback when user presses up from the first item.
   * If provided, navigation will not wrap to the last item.
   */
  readonly onUpFromFirstItem?: () => void;

  /**
   * Callback when user presses down from the last item.
   * If provided, navigation will not wrap to the first item.
   */
  readonly onDownFromLastItem?: () => void;

  /**
   * Callback when input mode should be toggled for an option.
   * Called when Tab is pressed (to enter or exit input mode).
   */
  readonly onInputModeToggle?: (value: T) => void;

  /**
   * Callback to open external editor for editing input option values.
   * When provided, ctrl+g will trigger this callback in input options
   * with the current value and a setter function to update the internal state.
   */
  readonly onOpenEditor?: (currentValue: string, setValue: (value: string) => void) => void;

  /**
   * Optional callback when an image is pasted into an input option.
   */
  readonly onImagePaste?: (
    base64Image: string,
    mediaType?: string,
    filename?: string,
    dimensions?: ImageDimensions,
    sourcePath?: string,
  ) => void;

  /**
   * Pasted content to display inline in input options.
   */
  readonly pastedContents?: Record<number, PastedContent>;

  /**
   * Callback to remove a pasted image by its ID.
   */
  readonly onRemoveImage?: (id: number) => void;

  /**
   * densable inner oo `onRowKeyDown`.
   */
  readonly onRowKeyDown?: (event: KeyboardEvent, focusedIndex: number) => void;

  /**
   * Official 2.1.327 (#500): when true, Down arrow stops at the last row (No)
   * instead of wrapping around, and a digit past the last option focuses No.
   */
  readonly stopsAtLastRow?: boolean;

  /**
   * Official 2.1.332 (#113): when true and `declineValue` is set, jump keys
   * (Home, End, PgUp, PgDn) focus `declineValue` instead of jumping onto a
   * destructive confirm option.
   */
  readonly jumpsGoToNo?: boolean;

  /**
   * When true, Up arrow stays on the first row instead of wrapping around.
   */
  readonly holdsFirstRow?: boolean;
};

/**
 * Official 2.1.327 (#500, SEA `Yn`): permission prompts stop at the last row (No)
 * instead of wrapping when indexes are shown (or `declineValue` is the last row).
 */
export function shouldStopAtLastRow<T>(
  hideIndexes: boolean,
  options: readonly OptionWithDescription<T>[],
  declineValue?: T,
  explicit?: boolean,
): boolean {
  if (explicit !== undefined) return explicit;
  return !hideIndexes && declineValue !== undefined && options.at(-1)?.value === declineValue;
}

/**
 * Official 2.1.327 (#467, SEA `kAe`): state transition for screen-reader early
 * digit + Enter handling so an early digit+Enter clears the refusal latch and
 * never causes the next digit to be dropped.
 */
/**
 * Official 2.1.345 (#342): in screen reader mode, Ctrl+C clears a non-empty
 * text input field inside prompts instead of falling through to exit.
 */
export function shouldCtrlCClearPromptInput(inputValue: string, ctrl: boolean, meta: boolean, key: string): boolean {
  return ctrl && !meta && key.toLowerCase() === 'c' && inputValue.length > 0;
}

export function advanceScreenReaderEarlyInput(state: {
  earlyRefused: 'digit' | 'text' | null;
  refusing: boolean;
  key: 'return' | 'digit' | 'other';
  optionCount: number;
}): {
  earlyRefused: 'digit' | 'text' | null;
  action: 'ignore' | 'clear-and-warn' | 'accept';
  warning?: string;
} {
  if (state.key === 'return') {
    if (state.refusing && state.earlyRefused !== 'digit') {
      return { earlyRefused: state.earlyRefused, action: 'ignore' };
    }
    if (state.earlyRefused !== null) {
      return {
        earlyRefused: null,
        action: 'clear-and-warn',
        warning: `Nothing was chosen. Enter a number between 1 and ${state.optionCount}.`,
      };
    }
    return { earlyRefused: null, action: 'accept' };
  }
  if (state.key === 'digit') {
    if (state.earlyRefused !== null) {
      return { earlyRefused: state.earlyRefused, action: 'ignore' };
    }
    if (state.refusing) {
      return { earlyRefused: 'digit', action: 'ignore' };
    }
    return { earlyRefused: null, action: 'accept' };
  }
  return { earlyRefused: state.earlyRefused, action: 'accept' };
}

/**
 * #865 — In vim mode, pressing Esc while typing in a free-text input option
 * transitions INSERT → NORMAL instead of discarding the answer; Esc cancels
 * only once in NORMAL mode (or when vim mode is off / non-input option focused).
 */
export function resolveSelectCancelAction(opts: {
  vimModeEnabled: boolean;
  isInputFocused: boolean;
  inputVimMode: 'INSERT' | 'NORMAL';
}): 'enter-normal' | 'cancel' {
  if (opts.vimModeEnabled && opts.isInputFocused && opts.inputVimMode === 'INSERT') {
    return 'enter-normal';
  }
  return 'cancel';
}

/**
 * Official 2.1.337 (#343) `chunk-468v55tr.js`: returns true when input is armed.
 * When `armAfterMs` is omitted (`undefined`), menus/dialogs arm immediately and
 * never drop keys pressed just after opening.
 */
export function isSelectInputArmed(openedAt: number, armAfterMs: number | undefined, now = Date.now()): boolean {
  if (armAfterMs === undefined || armAfterMs <= 0) return true;
  return now - openedAt >= armAfterMs;
}

export function Select<T>({
  isDisabled = false,
  hideIndexes = false,
  visibleOptionCount = 5,
  overflowHint: overflowHintProp,
  scrollBar = true,
  onDisabledRowClick,
  emptyMessage,
  hiddenBelowUnit,
  hoverStyle,
  pointerWhileDisabled = false,
  highlightText,
  options,
  columnSizingOptions,
  inputChromeWidth = 0,
  defaultValue,
  selectedValue,
  onCancel,
  onChange,
  onFocus,
  defaultFocusValue,
  layout = 'compact',
  disableSelection = false,
  disablePrintableKeybindings = false,
  declineValue,
  refuseInput: refuseInputProp,
  armAfterMs,
  hidePromptWhileDisabled = false,
  arrowNav = false,
  inlineDescriptions = false,
  onUpFromFirstItem,
  onDownFromLastItem,
  onInputModeToggle,
  onOpenEditor,
  onImagePaste,
  pastedContents,
  onRemoveImage,
  onRowKeyDown,
  stopsAtLastRow: stopsAtLastRowProp,
  jumpsGoToNo = false,
  holdsFirstRow = false,
}: SelectProps<T>): React.ReactNode {
  const openedAtRef = useRef(Date.now());
  const refuseInput =
    refuseInputProp !== undefined || (armAfterMs !== undefined && armAfterMs > 0)
      ? () => !isSelectInputArmed(openedAtRef.current, armAfterMs) || Boolean(refuseInputProp?.())
      : undefined;
  // Image selection mode state
  const [imagesSelected, setImagesSelected] = useState(false);
  const [selectedImageIndex, setSelectedImageIndex] = useState(0);

  // State for input type options
  const [inputValues, setInputValues] = useState<Map<T, string>>(() => {
    const initialMap = new Map<T, string>();
    options.forEach(option => {
      if (option.type === 'input' && option.initialValue) {
        initialMap.set(option.value, option.initialValue);
      }
    });
    return initialMap;
  });

  // Track the last initialValue we synced, so we can detect user edits
  const lastInitialValues = useRef<Map<T, string>>(new Map());

  // Sync initialValue changes to inputValues state, but only if user hasn't edited
  useEffect(() => {
    for (const option of options) {
      if (option.type === 'input' && option.initialValue !== undefined) {
        const lastInitial = lastInitialValues.current.get(option.value) ?? '';
        const currentValue = inputValues.get(option.value) ?? '';
        const newInitial = option.initialValue;

        // Only update if:
        // 1. The initialValue has changed
        // 2. The user hasn't edited (current value still matches the last initialValue we set)
        if (newInitial !== lastInitial && currentValue === lastInitial) {
          setInputValues(prev => {
            const next = new Map(prev);
            next.set(option.value, newInitial);
            return next;
          });
        }

        // Always track the latest initialValue
        lastInitialValues.current.set(option.value, newInitial);
      }
    }
  }, [options, inputValues]);

  // densable leftover chrome Lo @203458487: T/S `$l`, latch U/Q, leftover
  // `H=max(1,q-Q)`, idle `hn=7` + floor(rows/2), overflowHint G, shell
  // `visibleCount:H` (this Select is Lo+oo welded).
  const leftoverHostRef = useRef<DOMElement | null>(null);
  const leftoverNnDt = useRef(new Set<DOMElement>()).current;
  const leftoverGet = useContext(AbovePromptLeftoverContext);
  const leftoverModal = useContext(LeftoverModalHostContext);
  const inModal = useIsInsideModal();
  // Gold `$e` is never leftover Lo. leftover `Select` `visibleCount===void 0`
  // → leftover Lo (`Xt` leftover chrome). `$e`/`Qi` (Resume, permission) never
  // claims leftover chrome — leftover xor claim here was analog extra (extra
  // tot bottom divider under Ask).
  // Gold leftover Select `visibleCount===void 0` → Lo. `$e` default 5 is never that host.
  const leftoverLoOn = leftoverSelectIsLo(visibleOptionCount);
  useLeftoverChromeClaim(
    leftoverHostRef,
    leftoverOwedRows(
      options.length,
      options.map(option => option.lines ?? leftoverNnItemLines(option.description)),
      options.map(option => option.heading === true),
      emptyMessage,
    ),
    leftoverLoOn,
  );
  const { subscribeLayout } = useApp();
  const terminalSize = useTerminalSize();
  const { rows: sizeRows, columns: sizeColumns } = useModalOrTerminalSize(terminalSize);
  const leftoverList = leftoverHostRef.current;
  const leftoverModalBox = leftoverModal?.box.current ?? null;
  // leftover Lo window/clip/GXt stay off (`leftoverLoOn` above).
  const leftoverLayoutTick = useSyncExternalStore(
    leftoverLoOn ? subscribeLayout : noopSubscribe,
    leftoverLoOn
      ? () => {
          const n = leftoverHostRef.current;
          return `${n?.yogaNode?.getComputedHeight() ?? 0}|${n?.yogaNode?.getComputedWidth() ?? 0}|${sizeRows}`;
        }
      : emptyLayoutSnapshot,
    emptyLayoutSnapshot,
  );
  void leftoverLayoutTick;
  const leftoverHostH = leftoverFHostHeight(leftoverModalBox, leftoverList);
  const rawLeftoverWidth = leftoverList?.yogaNode?.getComputedWidth();
  const leftoverWidth = rawLeftoverWidth !== undefined && Number.isFinite(rawLeftoverWidth) ? rawLeftoverWidth : 0;
  const leftoverChromeS = leftoverChromeQ(
    leftoverList,
    leftoverModalBox,
    leftoverChromeWalkParents(leftoverModal != null, leftoverLoOn),
  );
  const leftoverLatchRowsNow = leftoverLatchRows(inModal, leftoverModal?.rows, sizeRows, terminalSize.rows);
  const [chromeLatch, setChromeLatch] = useState<{
    rows: number;
    width: number;
    chrome: number;
  } | null>(null);
  const leftoverLatchNow = leftoverLoOn
    ? leftoverChromeLatch(chromeLatch, leftoverLatchRowsNow, leftoverWidth, leftoverChromeS)
    : { latch: chromeLatch, q: leftoverChromeS };
  if (leftoverLoOn && leftoverLatchNow.latch !== chromeLatch) {
    setChromeLatch(leftoverLatchNow.latch);
  }
  const leftoverVisible = leftoverSelectVisibleCount(
    leftoverLoOn,
    leftoverListVisibleCount(leftoverGet?.() ?? null, leftoverHostH, leftoverLatchNow.q),
    visibleOptionCount,
  );
  const leftoverAwareVisible = leftoverVisible;
  const overflowHint = leftoverOverflowHint(leftoverAwareVisible, overflowHintProp);
  const leftoverTt = leftoverLoOn
    ? leftoverAwareVisible
    : leftoverDollarTt(
        leftoverAwareVisible,
        leftoverDollarTtLayout(
          layout,
          inlineDescriptions,
          options.some(option => option.type === 'input'),
          options.some(option => Boolean(option.description)),
        ),
        sizeRows,
      );
  const leftoverWindow = leftoverLoOn
    ? leftoverInnerWindow(overflowHint, leftoverAwareVisible, options.length)
    : leftoverTt;
  const innerHint = leftoverLoOn ? leftoverInnerOverflowHint(overflowHint, leftoverAwareVisible) : overflowHintProp;
  const moreRowLines = leftoverLoOn ? leftoverMoreRowLines(overflowHint, leftoverAwareVisible, options.length) : false;

  const vimModeEnabled = getGlobalConfig().editorMode === 'vim';
  const [inputVimMode, setInputVimMode] = useState<'INSERT' | 'NORMAL'>('INSERT');
  const inputVimModeRef = useRef<'INSERT' | 'NORMAL'>('INSERT');
  inputVimModeRef.current = inputVimMode;
  const focusedValueRef = useRef<T | undefined>(undefined);
  const effectiveOnCancel = () => {
    const focusedOpt = options.find(opt => opt.value === focusedValueRef.current);
    const action = resolveSelectCancelAction({
      vimModeEnabled,
      isInputFocused: focusedOpt?.type === 'input',
      inputVimMode: inputVimModeRef.current,
    });
    if (action === 'enter-normal') {
      inputVimModeRef.current = 'NORMAL';
      setInputVimMode('NORMAL');
      return;
    }
    onCancel?.();
  };

  const effectiveStopsAtLastRow = shouldStopAtLastRow(
    hideIndexes && declineValue === undefined,
    options,
    declineValue,
    stopsAtLastRowProp,
  );

  const state = useSelectState({
    visibleOptionCount: leftoverWindow,
    moreRowLines,
    options,
    defaultValue,
    selectedValue,
    onChange,
    onCancel: onCancel ? effectiveOnCancel : undefined,
    onFocus,
    focusValue: defaultFocusValue,
    stopsAtLastRow: effectiveStopsAtLastRow,
    holdsFirstRow,
  });
  focusedValueRef.current = state.focusedValue;
  // Official 2.1.328 (`Select` @308095034 @48887): attach InputGate `.no`
  // metadata onto the Select container DOMElement so early-key dropping
  // exempts the decline option shortcut key, respects decline-input typing,
  // and redirects stray printable text to `declineValue`.
  useLayoutEffect(() => {
    const host = leftoverHostRef.current;
    if (!host) return;
    if (declineValue === undefined) {
      host.no = undefined;
      return;
    }
    const indexOf = (val: T): number =>
      options.filter(opt => opt.marker === undefined).findIndex(opt => opt.value === val) + 1;
    host.no = {
      key: `"${indexOf(declineValue)}"`,
      isBeingTyped: () =>
        options.some(
          opt => opt.type === 'input' && opt.value === declineValue && opt.value === state.getFocusedValue(),
        ),
      goTo() {
        const prev = state.getFocusedValue();
        state.focusOption(declineValue);
        return () => state.focusOption(prev);
      },
    };
    return () => {
      host.no = undefined;
    };
  });
  useEffect(() => {
    inputVimModeRef.current = 'INSERT';
    setInputVimMode('INSERT');
  }, [state.focusedValue]);

  // densable yln + Dql: disableSelection===true hides onClick; 'numeric' stays clickable.
  const isStrayClick = useStrayClickGuard();
  const clock = useContext(ClockContext);
  const jePressedRef = useRef<{ at: number; row: number } | null>(null);
  const leftoverJePress = leftoverJePressEnabled(isDisabled, onDisabledRowClick)
    ? (direction: number) => (event: ClickEvent) => {
        if (isStrayClick(event)) return;
        jePressedRef.current = { at: clock?.now() ?? Date.now(), row: event.row };
        state.scrollToEdge(direction, isDisabled);
        if (isDisabled) onDisabledRowClick?.(state.focusedIndex);
      }
    : undefined;
  const leftoverPnRows = leftoverLoOn
    ? leftoverPnWindow(leftoverWindow, leftoverMarkerLines(moreRowLines))
    : leftoverWindow;
  const leftoverFits = leftoverPnFits(leftoverLineCount(options), leftoverPnRows);
  const leftoverShown = leftoverLoOn
    ? state.visibleOptions.reduce(
        (acc, option) => acc + (leftoverHeadingOccupiesLine(option.heading) ? 1 : leftoverChildRows(option.lines)),
        0,
      )
    : state.visibleOptions.length;
  const leftoverSpare = leftoverPnSpareLines(leftoverFits, leftoverPnRows, leftoverShown);
  const leftoverLineStart = leftoverWindowStartLine(options, state.visibleFromIndex);
  const leftoverBarVisible = leftoverPnBarVisible(leftoverLineStart, leftoverLineStart + leftoverPnRows, leftoverSpare);
  const leftoverScrollOn = leftoverPnScrollOn(leftoverFits);
  // Gold `$e` `FTt` — `if(o||i-t>=a) onWheel:void 0`. leftover inner
  // `!ee&&!ne.fits` is leftover `oo`/`bn`, not CustomSelect Resume.
  const leftoverWheel = leftoverLoOn
    ? leftoverWheelOn(isDisabled, leftoverFits)
    : leftoverFttWheelOn(isDisabled, state.visibleFromIndex, state.visibleToIndex, options.length);
  const leftoverShouldDropWheel = useShouldDropWheel();
  const leftoverArrow = (more: boolean, edge: boolean) => leftoverSelectArrowOn(leftoverLoOn, innerHint, more, edge);
  const leftoverHiddenBelow = leftoverGhOn(
    hiddenBelowUnit,
    state.visibleFromIndex,
    state.visibleToIndex,
    options.length,
  ) ? (
    <Box paddingLeft={3} height={1}>
      <Text dimColor>{leftoverGhLine(options.length - state.visibleToIndex, hiddenBelowUnit)}</Text>
    </Box>
  ) : null;
  const leftoverNn = leftoverLoOn
    ? leftoverNnFromOptions(
        leftoverNnLiveWidth(
          leftoverHostRef.current?.yogaNode?.getComputedWidth() ?? 0,
          leftoverWidth || terminalSize.columns,
          leftoverNnDtWidth(leftoverNnDt),
        ),
        options.map(option => ({
          iconWidth: leftoverNnIconWidth(option.icon),
          name: getTextContent(option.label),
          facts: leftoverNnFacts(option.meta),
        })),
      )
    : undefined;
  const leftoverScreenReader = useContext(AccessibilityContext);
  const keybindingCtx = useOptionalKeybindingContext();
  const leftoverHasKeybinding = keybindingCtx !== null;
  const leftoverSrRadio = leftoverScreenReaderRadio(leftoverScreenReader, onChange !== undefined);
  // Official 2.1.327 (#446): gate focus reclaim on options.length > 0 so late-loaded
  // rows trigger a fresh focus reclaim when transitioning from 0 -> N rows.
  const leftoverFocusOn = leftoverBgOn(!isDisabled && options.length > 0, leftoverSrRadio);
  const leftoverG5Nav = leftoverNavigableCount(options);
  const [leftoverG5Typed, setLeftoverG5Typed] = useState('');
  const [leftoverG5Error, setLeftoverG5Error] = useState<string | null>(null);
  const [leftoverG5ArrowNav, setLeftoverG5ArrowNav] = useState(false);
  const inputClock = useInputNow();
  const srEarlyRefusedRef = useRef<'digit' | 'text' | null>(null);
  const [srInputOptionValue, setSrInputOptionValue] = useState<T | null>(null);
  // Official 2.1.348 (#430): pending Tab-toggled note target in screen reader mode.
  const [srPendingNoteValue, setSrPendingNoteValue] = useState<T | null>(null);
  const srInputOption =
    srInputOptionValue !== null
      ? options.find(
          (opt): opt is Extract<OptionWithDescription<T>, { type: 'input' }> =>
            opt.type === 'input' && opt.value === srInputOptionValue,
        )
      : undefined;
  useEffect(() => {
    if (srPendingNoteValue === null) return;
    const promoted = options.find(
      (opt): opt is Extract<OptionWithDescription<T>, { type: 'input' }> =>
        opt.type === 'input' && opt.value === srPendingNoteValue,
    );
    setSrPendingNoteValue(null);
    if (promoted) {
      const initial = promoted.initialValue ?? '';
      setSrInputOptionValue(promoted.value);
      setLeftoverG5Typed(initial);
      promoted.onChange(initial);
      state.focusOption(promoted.value);
      setLeftoverG5Error(null);
      const navIdx = options.filter(opt => opt.heading !== true).findIndex(opt => opt.value === promoted.value) + 1;
      announceForScreenReader(
        `Note field for option ${navIdx} (${getTextContent(promoted.label)}). Type a note and press Enter to submit, or Escape to return to the list.`,
      );
    }
  }, [srPendingNoteValue, options, state]);
  const srInputIndex = srInputOption
    ? options.filter(opt => opt.heading !== true).findIndex(opt => opt.value === srInputOption.value) + 1
    : undefined;
  const leftoverG5CursorActive = leftoverG5PromptCursorOn(isDisabled, disableSelection === true, leftoverG5ArrowNav);
  const leftoverPin = () => {
    const typed = leftoverG5FocusTyped(options, state.focusedValue);
    if (typed === null) return;
    const nav = leftoverG5ParseIndex(typed, leftoverG5Nav);
    if (nav === null) return;
    const from = leftoverPnPin(
      state.visibleFromIndex,
      leftoverPnCursorInView(nav, state.visibleFromIndex, state.visibleToIndex),
      nav,
    );
    if (from !== state.visibleFromIndex) state.scrollTo(from);
  };
  const leftoverDrawLabels = leftoverG5DrawLabels(leftoverSrRadio);
  const leftoverG5Map = leftoverG5Headings(
    options.map(option => ({ heading: option.heading, label: getTextContent(option.label) })),
  );
  const leftoverArrowNav = leftoverG5Dze(arrowNav);
  const leftoverShowPrompt = leftoverG5ShowPrompt(disableSelection === true, isDisabled, hidePromptWhileDisabled);
  const leftoverG5Text = leftoverSrRadio
    ? srInputOption
      ? `Enter note for option ${srInputIndex} (${getTextContent(srInputOption.label)}), or Escape for the list: ${leftoverG5Typed}`
      : `${leftoverG5Prompt(leftoverG5Nav, onCancel !== undefined, leftoverArrowNav)}${onInputModeToggle ? ' (select an option, then press Tab to add a note)' : ''}${leftoverG5Typed ? `: ${leftoverG5Typed}` : ''}${leftoverG5Error ? `\n${leftoverG5Error}` : ''}`
    : undefined;
  const leftoverClip = (option: OptionWithDescription<T>, node: React.ReactNode) => {
    // Gold `Oo` = `lines??1`. Resume `je` is option count — do not clip
    // description rows to leftover line occupancy (drops titles, jumps focus).
    if (!leftoverLoOn) return node;
    const height = leftoverRowClip(
      option.heading,
      option.lines ?? leftoverNnItemLines(option.description),
      leftoverWindow,
    );
    if (height === undefined) return node;
    return (
      <Box key={String(option.value)} height={height} overflow="hidden">
        {node}
      </Box>
    );
  };
  const leftoverG5Children = leftoverSrRadio
    ? (() => {
        const rows: React.ReactNode[] = [];
        let nav = 0;
        for (const option of options) {
          if (option.heading === true) continue;
          const attached = leftoverG5Map.get(nav);
          if (attached) {
            for (const heading of attached) {
              rows.push(
                <Text key={`leftover-g5-h-${nav}-${heading}`} dimColor>
                  {heading}
                </Text>,
              );
            }
          }
          rows.push(
            <Text key={String(option.value)}>
              {leftoverVmnRn(
                leftoverG5Index(nav),
                getTextContent(option.label),
                option.description,
                false,
                option.disabled === true,
                leftoverDrawLabels,
              )}
            </Text>,
          );
          nav++;
        }
        const trailing = leftoverG5Map.get(nav);
        if (trailing) {
          for (const heading of trailing) {
            rows.push(
              <Text key={`leftover-g5-t-${heading}`} dimColor>
                {heading}
              </Text>,
            );
          }
        }
        return rows;
      })()
    : null;
  const leftoverG5Commit = (typed: string) => {
    if (disableSelection) return;
    leftoverPin();
    const items = options.filter(option => option.heading !== true);
    const focused = items.find(option => option.type === 'input' && option.value === state.focusedValue);
    if (focused?.type === 'input' || srInputOption) {
      const activeInput = srInputOption ?? focused;
      if (activeInput?.type === 'input') {
        if (typed === '' && !srInputOption) {
          setLeftoverG5Error(leftoverG5EmptyInput());
          return;
        }
        setSrInputOptionValue(null);
        onChange?.(activeInput.value);
        setLeftoverG5Typed('');
        setLeftoverG5Error(null);
        return;
      }
    }
    const idx = leftoverG5ParseIndex(typed, leftoverG5Nav);
    if (idx === null) {
      setLeftoverG5Error(leftoverG5Invalid(typed, leftoverG5Nav));
      return;
    }
    const option = items[idx];
    if (option?.disabled === true) {
      setLeftoverG5Error(leftoverG5Disabled(idx + 1));
      return;
    }
    if (option?.type === 'input') {
      const initial = option.initialValue ?? '';
      setSrInputOptionValue(option.value);
      setLeftoverG5Typed(initial);
      option.onChange(initial);
      state.focusOption(option.value);
      setLeftoverG5Error(null);
      return;
    }
    if (option !== undefined) {
      state.focusOption(option.value);
      onChange?.(option.value);
      setLeftoverG5Typed('');
      setLeftoverG5Error(null);
    }
  };
  const leftoverBindKeyDown = (event: KeyboardEvent) => {
    if (isDisabled) return;
    // Official 2.1.305 (#1053): when disablePrintableKeybindings is set and focus
    // is not on an input option, printable keys move focus to declineValue (if set)
    // and non-key-name sequences are ignored.
    const focusedOpt = options.find(opt => opt.value === state.getFocusedValue());
    const isInputFocused = focusedOpt?.type === 'input';
    // Official 2.1.328 (#558): in terminals that send Alt/Option as Esc + key,
    // an unbound single-character printable Alt/Option key at a permission
    // prompt / question declines — without hijacking bound shortcuts or named
    // keys (e.g. Alt+Up / Alt+Down). Supports both `event.shortcutKey` (when
    // meta clears `event.key`) and `event.key`.
    const metaChar = event.shortcutKey || event.key;
    if (
      !leftoverSrRadio &&
      (disablePrintableKeybindings || declineValue !== undefined) &&
      !isInputFocused &&
      event.meta &&
      !event.ctrl &&
      !event.superKey &&
      isSinglePrintableChar(metaChar, event.name) &&
      !isMetaShortcutBound(keybindingCtx, metaChar, { shift: event.shift })
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (onCancel) {
        effectiveOnCancel();
      } else if (declineValue !== undefined) {
        state.focusOption(declineValue);
      }
      return;
    }
    const isNonKeyName = event.key.length > 1 && event.name !== event.key;
    const isPrintable = isNonKeyName || (!event.ctrl && !event.meta && !event.superKey && [...event.key].length === 1);
    // Official 2.1.339 (#48) & 2.1.341 (#242): when an input option opts into
    // `takesTypingFromOtherRows` (AskUserQuestion "Other" / ExitPlanMode feedback),
    // typing printable characters (excluding numeric option shortcuts 1..N and
    // space) while another option is focused immediately switches to that input
    // option and seeds its text.
    if (!leftoverSrRadio && !isInputFocused && isPrintable && !disablePrintableKeybindings) {
      const typingTarget = options.find(
        (opt): opt is Extract<OptionWithDescription<T>, { type: 'input' }> =>
          opt.type === 'input' && opt.takesTypingFromOtherRows === true && opt.disabled !== true,
      );
      const isDigitShortcut =
        !hideIndexes && /^[0-9]$/.test(event.key) && Number(event.key) >= 1 && Number(event.key) <= options.length;
      const isSpace = event.key === ' ' || event.name === 'space';
      if (typingTarget && !isDigitShortcut && !isSpace && event.key.length > 0) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const prevVal = inputValues.get(typingTarget.value) ?? typingTarget.initialValue ?? '';
        const nextVal = prevVal + event.key;
        setInputValues(prev => {
          const next = new Map(prev);
          next.set(typingTarget.value, nextVal);
          return next;
        });
        typingTarget.onChange(nextVal);
        state.focusOption(typingTarget.value);
        return;
      }
    }
    if (!leftoverSrRadio && disablePrintableKeybindings && !isInputFocused && isPrintable) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (declineValue !== undefined) {
        state.focusOption(declineValue);
      }
      return;
    }
    if (leftoverSrRadio) {
      if (shouldCtrlCClearPromptInput(leftoverG5Typed, event.ctrl, event.meta, event.key)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        srEarlyRefusedRef.current = null;
        if (srInputOption) {
          srInputOption.onChange('');
        }
        setLeftoverG5Typed('');
        setLeftoverG5Error(null);
        announceForScreenReader('Cleared');
        return;
      }
      if (event.ctrl || event.meta) return;
      if (event.key === 'escape') {
        event.preventDefault();
        srEarlyRefusedRef.current = null;
        if (srInputOption) {
          srInputOption.onChange(srInputOption.initialValue ?? '');
          if (onInputModeToggle) {
            onInputModeToggle(srInputOption.value);
          }
          setSrInputOptionValue(null);
          setSrPendingNoteValue(null);
          setLeftoverG5Typed('');
          setLeftoverG5Error(null);
          const firstNav = options.find(opt => opt.heading !== true && !opt.disabled) ?? options[0];
          if (firstNav) state.focusOption(firstNav.value);
          return;
        }
        onCancel?.();
        return;
      }
      // Official 2.1.348 (#430): select an option (by typing its number or arrowing)
      // then press Tab to open or close the permission prompt note field in SR mode.
      if (event.key === 'tab' && !event.shift && onInputModeToggle) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (srInputOption) {
          srInputOption.onChange(srInputOption.initialValue ?? '');
          onInputModeToggle(srInputOption.value);
          setSrInputOptionValue(null);
          setSrPendingNoteValue(null);
          setLeftoverG5Typed('');
          setLeftoverG5Error(null);
          announceForScreenReader('Note field closed');
          return;
        }
        const targetOption = resolveScreenReaderTabNoteTarget(options, leftoverG5Typed, state.focusedValue);
        if (targetOption && targetOption.disabled !== true) {
          state.focusOption(targetOption.value);
          setLeftoverG5Error(null);
          if (targetOption.type === 'input') {
            const initial = targetOption.initialValue ?? '';
            setSrInputOptionValue(targetOption.value);
            setLeftoverG5Typed(initial);
            targetOption.onChange(initial);
            const navIdx =
              options.filter(opt => opt.heading !== true).findIndex(opt => opt.value === targetOption.value) + 1;
            announceForScreenReader(
              `Note field for option ${navIdx} (${getTextContent(targetOption.label)}). Type a note and press Enter to submit, or Escape to return to the list.`,
            );
          } else {
            setSrPendingNoteValue(targetOption.value);
            onInputModeToggle(targetOption.value);
          }
        }
        return;
      }
      // Official 2.1.327 (#520): ignore non-Esc answers briefly after SIGCONT.
      if (isWithinSigcontGraceWindow() || isInSigcontResumeGrace(inputClock)) {
        return;
      }
      if (event.key === 'return') {
        event.preventDefault();
        // Official 2.1.327 (#467): when a digit was refused during the early settle
        // window, Enter clears `srEarlyRefusedRef` and notifies instead of leaving
        // the latch stuck and dropping the next number.
        const step = advanceScreenReaderEarlyInput({
          earlyRefused: srEarlyRefusedRef.current,
          refusing: leftoverG5Refuse(refuseInput),
          key: 'return',
          optionCount: leftoverG5Nav,
        });
        srEarlyRefusedRef.current = step.earlyRefused;
        if (step.action === 'ignore') return;
        if (step.action === 'clear-and-warn') {
          setLeftoverG5Typed('');
          setLeftoverG5ArrowNav(false);
          setLeftoverG5Error(step.warning ?? null);
          return;
        }
        if (srInputOption) {
          leftoverG5Commit(leftoverG5Typed);
          return;
        }
        const kind = leftoverG5SubmitKind(leftoverG5Typed, leftoverG5ArrowNav);
        if (kind === 'typed') leftoverG5Commit(leftoverG5Typed);
        else if (kind === 'focus') {
          const typed = leftoverG5FocusTyped(options, state.focusedValue);
          if (typed !== null) leftoverG5Commit(typed);
        }
        return;
      }
      if (event.key === 'backspace' || event.key === 'delete') {
        event.preventDefault();
        const next = leftoverG5Typed.slice(0, -1);
        if (srInputOption) {
          srInputOption.onChange(next);
        }
        setLeftoverG5Typed(next);
        setLeftoverG5Error(null);
        return;
      }
      if (srInputOption) {
        if (
          (event.key.length === 1 || event.key === 'space' || isMultiCharTextEvent(event)) &&
          !event.ctrl &&
          !event.meta
        ) {
          event.preventDefault();
          const ch = event.key === 'space' ? ' ' : event.key;
          const next = leftoverG5Typed + ch;
          srInputOption.onChange(next);
          setLeftoverG5Typed(next);
        }
        return;
      }
      if (leftoverArrowNav && (event.name === 'up' || event.name === 'down')) {
        event.preventDefault();
        if (leftoverG5Refuse(refuseInput)) return;
        srEarlyRefusedRef.current = null;
        setLeftoverG5Error(null);
        setLeftoverG5Typed('');
        setLeftoverG5ArrowNav(true);
        leftoverPin();
        if (event.name === 'up') state.focusPreviousOption();
        else state.focusNextOption();
        return;
      }
      if (leftoverG5Digit(event.key)) {
        event.preventDefault();
        const step = advanceScreenReaderEarlyInput({
          earlyRefused: srEarlyRefusedRef.current,
          refusing: leftoverG5Refuse(refuseInput),
          key: 'digit',
          optionCount: leftoverG5Nav,
        });
        srEarlyRefusedRef.current = step.earlyRefused;
        if (step.action === 'ignore') {
          setLeftoverG5Error(null);
          return;
        }
        setLeftoverG5Error(null);
        setLeftoverG5Typed(prev => prev + event.key);
        return;
      }
      if (leftoverScreenReaderEatKey(event.key)) event.stopPropagation();
      return;
    }
    if (event.key === 'return' && leftoverBindAcceptOn(!disableSelection, leftoverHasKeybinding)) {
      state.selectFocusedOption();
      const focused = state.getFocusedValue();
      if (focused !== undefined) state.onChange?.(focused);
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    onRowKeyDown?.(event, Math.max(0, state.focusedIndex - 1));
  };
  const optionOnClick = (option: OptionWithDescription<T>) => {
    if ((isDisabled && !pointerWhileDisabled) || disableSelection === true || option.disabled === true) {
      return undefined;
    }
    return (event: ClickEvent) => {
      if (isStrayClick(event)) {
        return;
      }
      if (leftoverJeDropsClick(jePressedRef.current, event.row, clock?.now() ?? Date.now())) {
        event.dropAsStray();
        return;
      }
      if (option.type === 'input') {
        state.focusOption(option.value);
      } else {
        state.onChange?.(option.value);
      }
    };
  };

  const handlePasteFromOtherRows = usePasteFromOtherRows({
    options,
    focusedValue: state.focusedValue,
    focusOption: state.focusOption,
  });

  useSelectInput({
    isDisabled,
    disableSelection: disableSelection || (hideIndexes || disablePrintableKeybindings ? 'numeric' : false),
    disablePrintableKeybindings,
    declineValue,
    stopsAtLastRow: effectiveStopsAtLastRow,
    jumpsGoToNo,
    state,
    options,
    isMultiSelect: false, // Select is always single-choice
    onUpFromFirstItem,
    onDownFromLastItem,
    onInputModeToggle,
    inputValues,
    imagesSelected,
    onEnterImageSelection: () => {
      if (pastedContents && Object.values(pastedContents).some(c => c.type === 'image')) {
        const imageCount = count(Object.values(pastedContents), c => c.type === 'image');
        setImagesSelected(true);
        setSelectedImageIndex(imageCount - 1);
        return true;
      }
      return false;
    },
  });

  const styles = {
    container: () => ({ flexDirection: 'column' as const }),
    highlightedText: () => ({ bold: true }),
  };

  if (leftoverSrRadio) {
    // Official 2.1.323 (#2089) `Vo`: accept pasted / dictated text into screen
    // reader input options instead of dropping PasteEvent.
    const handleSrPaste = (pasteEvent: PasteEvent): void => {
      if (isDisabled || !srInputOption) return;
      const text = pasteEvent.rawEndedWithFocusTail ? pasteEvent.text.replace(/\[[IO]$/, '') : pasteEvent.text;
      if (text === '') return;
      pasteEvent.preventDefault();
      const next = leftoverG5Typed + text;
      srInputOption.onChange(next);
      setLeftoverG5Typed(next);
    };
    return React.createElement(
      leftoverXeFrame,
      {
        hostRef: leftoverHostRef,
        onKeyDown: leftoverBindKeyDown,
        onPaste: handleSrPaste,
        emptyMessage,
        optionCount: options.length,
        g5Prompt: leftoverG5Text,
        g5CursorActive: leftoverG5CursorActive,
        g5ShowPrompt: leftoverShowPrompt,
      },
      leftoverG5Children,
    );
  }

  if (layout === 'expanded') {
    const maxIndexWidth = state.options.length.toString().length;

    return leftoverListFrame({
      hostRef: leftoverHostRef,
      moreRowLines,
      // Gold `$e` has no leftover GXt `$e` track.
      // leftover inner `oo` `W=!0` only on leftover Lo (this Select is `$e`).
      scrollBar: leftoverLoOn && scrollBar,
      gxtHeight: leftoverAwareVisible,
      spare: leftoverSpare,
      aboveCount: state.visibleFromIndex,
      belowCount: Math.max(0, options.length - state.visibleToIndex),
      innerHint,
      onJePress: leftoverJePress,
      emptyMessage,
      optionCount: options.length,
      offset: leftoverLineStart,
      visible: leftoverBarVisible,
      total: leftoverLineCount(options),
      onScrollTo: leftoverScrollOn
        ? (offset: number) => {
            state.scrollTo(leftoverLineToNav(options, offset));
          }
        : () => undefined,
      onScrollBy: state.scrollBy,
      jeDropsRef: jePressedRef,
      now: () => clock?.now() ?? Date.now(),
      wheelOn: leftoverWheel,
      shouldDropWheel: leftoverShouldDropWheel,
      scrollViewport: state.scrollViewport,
      onKeyDown: leftoverBindKeyDown,
      onPaste: handlePasteFromOtherRows,
      windowStart: state.visibleFromIndex,
      focusOn: leftoverFocusOn,
      screenReader: leftoverScreenReader,
      nnDt: leftoverNnDt,
      hiddenBelow: leftoverHiddenBelow,
      fttInner: !leftoverLoOn,
      children: state.visibleOptions.map((option, index) => {
        const isFirstVisibleOption = option.index === state.visibleFromIndex;
        const isLastVisibleOption = option.index === state.visibleToIndex - 1;
        const areMoreOptionsBelow = state.visibleToIndex < options.length;
        const areMoreOptionsAbove = state.visibleFromIndex > 0;

        const i = state.visibleFromIndex + index + 1;

        const isFocused = !isDisabled && state.focusedValue === option.value;
        const isSelected = state.value === option.value;

        // Handle input type options
        if (option.type === 'input') {
          const inputValue = inputValues.has(option.value) ? inputValues.get(option.value)! : option.initialValue || '';

          return (
            <SelectInputOption
              key={String(option.value)}
              option={option}
              isFocused={isFocused}
              isSelected={isSelected}
              shouldShowDownArrow={leftoverArrow(areMoreOptionsBelow, isLastVisibleOption)}
              shouldShowUpArrow={leftoverArrow(areMoreOptionsAbove, isFirstVisibleOption)}
              maxIndexWidth={maxIndexWidth}
              index={i}
              hideIndex={hideIndexes}
              extraChromeWidth={inputChromeWidth}
              inputValue={inputValue}
              onInputChange={value => {
                setInputValues(prev => {
                  const next = new Map(prev);
                  next.set(option.value, value);
                  return next;
                });
              }}
              onSubmit={(value: string) => {
                const hasImageAttachments =
                  pastedContents && Object.values(pastedContents).some(c => c.type === 'image');
                if (value.trim() || hasImageAttachments || option.allowEmptySubmitToCancel) {
                  onChange?.(option.value);
                } else {
                  onCancel?.();
                }
              }}
              onExit={onCancel ? effectiveOnCancel : undefined}
              layout="expanded"
              showLabel={inlineDescriptions}
              onOpenEditor={onOpenEditor}
              resetCursorOnUpdate={option.resetCursorOnUpdate}
              onImagePaste={onImagePaste}
              pastedContents={pastedContents}
              onRemoveImage={onRemoveImage}
              imagesSelected={imagesSelected}
              selectedImageIndex={selectedImageIndex}
              onImagesSelectedChange={setImagesSelected}
              onSelectedImageIndexChange={setSelectedImageIndex}
              onClick={optionOnClick(option)}
              hoverStyle={hoverStyle}
            />
          );
        }

        // Handle text type options
        let label: ReactNode = option.label;

        // Only apply highlight when label is a string
        if (typeof option.label === 'string' && highlightText && option.label.includes(highlightText)) {
          const labelText = option.label;
          const index = labelText.indexOf(highlightText);

          label = (
            <>
              {labelText.slice(0, index)}
              <Text {...styles.highlightedText()}>{highlightText}</Text>
              {labelText.slice(index + highlightText.length)}
            </>
          );
        }

        const isOptionDisabled = option.disabled === true;
        const optionColor = isOptionDisabled
          ? undefined
          : isSelected
            ? 'success'
            : isFocused
              ? 'suggestion'
              : undefined;

        return leftoverClip(
          option,
          <Box key={String(option.value)} flexDirection="column" flexShrink={0}>
            <SelectOption
              isFocused={isFocused}
              isSelected={isSelected}
              shouldShowDownArrow={leftoverArrow(areMoreOptionsBelow, isLastVisibleOption)}
              shouldShowUpArrow={leftoverArrow(areMoreOptionsAbove, isFirstVisibleOption)}
              onClick={optionOnClick(option)}
              hoverStyle={hoverStyle}
              description={leftoverNn ? option.description : undefined}
              icon={option.icon}
              meta={leftoverNn ? leftoverNnFacts(option.meta) : undefined}
              iconWidth={leftoverNn?.iconWidth}
              nameWidth={leftoverNn?.nameWidth}
              factsWidth={leftoverNn?.factsWidth}
            >
              <Text dimColor={isOptionDisabled} color={optionColor}>
                {label}
              </Text>
            </SelectOption>
            {!leftoverNn && option.description && (
              <Box paddingLeft={2}>
                <Text dimColor={isOptionDisabled || option.dimDescription !== false} color={optionColor}>
                  <Ansi>{option.description}</Ansi>
                </Text>
              </Box>
            )}
            <Text> </Text>
          </Box>,
        );
      }),
    });
  }

  if (layout === 'compact-vertical') {
    const maxIndexWidth = hideIndexes ? 0 : state.options.length.toString().length;
    const leftoverColumnWidth = leftoverCompactVerticalColumnWidth(
      options.map(option => ({
        type: option.type,
        label: option.label,
        description: option.description,
        placeholder: option.type === 'input' ? option.placeholder : undefined,
      })),
      hideIndexes,
      maxIndexWidth,
    );

    return leftoverListFrame({
      hostRef: leftoverHostRef,
      moreRowLines,
      // Gold `$e` has no leftover GXt `$e` track.
      // leftover inner `oo` `W=!0` only on leftover Lo (this Select is `$e`).
      scrollBar: leftoverLoOn && scrollBar,
      gxtHeight: leftoverAwareVisible,
      spare: leftoverSpare,
      aboveCount: state.visibleFromIndex,
      belowCount: Math.max(0, options.length - state.visibleToIndex),
      innerHint,
      onJePress: leftoverJePress,
      emptyMessage,
      optionCount: options.length,
      offset: leftoverLineStart,
      visible: leftoverBarVisible,
      total: leftoverLineCount(options),
      onScrollTo: leftoverScrollOn
        ? (offset: number) => {
            state.scrollTo(leftoverLineToNav(options, offset));
          }
        : () => undefined,
      onScrollBy: state.scrollBy,
      jeDropsRef: jePressedRef,
      now: () => clock?.now() ?? Date.now(),
      wheelOn: leftoverWheel,
      shouldDropWheel: leftoverShouldDropWheel,
      scrollViewport: state.scrollViewport,
      onKeyDown: leftoverBindKeyDown,
      onPaste: handlePasteFromOtherRows,
      windowStart: state.visibleFromIndex,
      focusOn: leftoverFocusOn,
      screenReader: leftoverScreenReader,
      nnDt: leftoverNnDt,
      hiddenBelow: leftoverHiddenBelow,
      fttInner: !leftoverLoOn,
      children: state.visibleOptions.map((option, index) => {
        const isFirstVisibleOption = option.index === state.visibleFromIndex;
        const isLastVisibleOption = option.index === state.visibleToIndex - 1;
        const areMoreOptionsBelow = state.visibleToIndex < options.length;
        const areMoreOptionsAbove = state.visibleFromIndex > 0;

        const i = state.visibleFromIndex + index + 1;

        const isFocused = !isDisabled && state.focusedValue === option.value;
        const isSelected = state.value === option.value;

        // Handle input type options
        if (option.type === 'input') {
          const inputValue = inputValues.has(option.value) ? inputValues.get(option.value)! : option.initialValue || '';

          return (
            <Box
              key={String(option.value)}
              width={leftoverColumnWidth}
              flexDirection="column"
              flexShrink={0}
              alignItems="stretch"
            >
              <SelectInputOption
                option={option}
                isFocused={isFocused}
                isSelected={isSelected}
                shouldShowDownArrow={leftoverArrow(areMoreOptionsBelow, isLastVisibleOption)}
                shouldShowUpArrow={leftoverArrow(areMoreOptionsAbove, isFirstVisibleOption)}
                maxIndexWidth={maxIndexWidth}
                index={i}
                hideIndex={hideIndexes}
                extraChromeWidth={inputChromeWidth}
                inputValue={inputValue}
                onInputChange={value => {
                  setInputValues(prev => {
                    const next = new Map(prev);
                    next.set(option.value, value);
                    return next;
                  });
                }}
                onSubmit={(value: string) => {
                  const hasImageAttachments =
                    pastedContents && Object.values(pastedContents).some(c => c.type === 'image');
                  if (value.trim() || hasImageAttachments || option.allowEmptySubmitToCancel) {
                    onChange?.(option.value);
                  } else {
                    onCancel?.();
                  }
                }}
                onExit={onCancel ? effectiveOnCancel : undefined}
                layout="compact"
                showLabel={inlineDescriptions}
                onOpenEditor={onOpenEditor}
                resetCursorOnUpdate={option.resetCursorOnUpdate}
                onImagePaste={onImagePaste}
                pastedContents={pastedContents}
                onRemoveImage={onRemoveImage}
                imagesSelected={imagesSelected}
                selectedImageIndex={selectedImageIndex}
                onImagesSelectedChange={setImagesSelected}
                onSelectedImageIndexChange={setSelectedImageIndex}
                onClick={optionOnClick(option)}
                hoverStyle={hoverStyle}
              />
            </Box>
          );
        }

        // Handle text type options
        let label: ReactNode = option.label;

        // Only apply highlight when label is a string
        if (typeof option.label === 'string' && highlightText && option.label.includes(highlightText)) {
          const labelText = option.label;
          const index = labelText.indexOf(highlightText);

          label = (
            <>
              {labelText.slice(0, index)}
              <Text {...styles.highlightedText()}>{highlightText}</Text>
              {labelText.slice(index + highlightText.length)}
            </>
          );
        }

        const isOptionDisabled = option.disabled === true;

        return leftoverClip(
          option,
          <Box
            key={String(option.value)}
            width={leftoverColumnWidth}
            flexDirection="column"
            flexShrink={0}
            alignItems="stretch"
          >
            <SelectOption
              isFocused={isFocused}
              isSelected={isSelected}
              shouldShowDownArrow={leftoverArrow(areMoreOptionsBelow, isLastVisibleOption)}
              shouldShowUpArrow={leftoverArrow(areMoreOptionsAbove, isFirstVisibleOption)}
              onClick={optionOnClick(option)}
              hoverStyle={hoverStyle}
              description={leftoverNn ? option.description : undefined}
              icon={option.icon}
              meta={leftoverNn ? leftoverNnFacts(option.meta) : undefined}
              iconWidth={leftoverNn?.iconWidth}
              nameWidth={leftoverNn?.nameWidth}
              factsWidth={leftoverNn?.factsWidth}
            >
              <>
                {!hideIndexes && (
                  <Text dimColor>
                    {(option.marker !== undefined ? option.marker : `${i}.`).padEnd(maxIndexWidth + 1)}
                  </Text>
                )}
                <Text
                  dimColor={isOptionDisabled}
                  color={isOptionDisabled ? undefined : isSelected ? 'success' : isFocused ? 'suggestion' : undefined}
                >
                  {label}
                </Text>
              </>
            </SelectOption>
            {!leftoverNn && option.description && (
              <Box paddingLeft={hideIndexes ? 4 : maxIndexWidth + 4}>
                <Text
                  dimColor={isOptionDisabled || option.dimDescription !== false}
                  color={isOptionDisabled ? undefined : isSelected ? 'success' : isFocused ? 'suggestion' : undefined}
                >
                  <Ansi>{option.description}</Ansi>
                </Text>
              </Box>
            )}
          </Box>,
        );
      }),
    });
  }

  const sizingOptions = columnSizingOptions ?? options;
  const maxIndexWidth = hideIndexes ? 0 : sizingOptions.length.toString().length;

  // Check if any visible options have descriptions (for two-column layout)
  // Also check that there are NO input options, since they're not supported in two-column layout
  // Skip two-column layout when inlineDescriptions is enabled
  const hasInputOptions = sizingOptions.some(opt => opt.type === 'input');
  const hasDescriptions = !inlineDescriptions && !hasInputOptions && sizingOptions.some(opt => opt.description);

  // densable `$e` Ye two-col → `Zi` @202785693 + inline Ze tick in label column.
  // Do not wrap with SelectOption/ListItem isSelected (that paints a second tick).
  if (hasDescriptions) {
    // Gold labelWidth: 2 + indexPad + label + (selected ? 2 : 0), capped at floor(columns * 0.6)
    const indexWidth = hideIndexes ? 0 : maxIndexWidth + 2;
    const rawMaxLabelWidth = Math.max(
      ...sizingOptions.map(opt => {
        if (opt.type === 'input') return 0;
        const labelText = getTextContent(opt.label);
        const checkmarkWidth = state.value === opt.value ? 2 : 0;
        return 2 + indexWidth + stringWidth(labelText) + checkmarkWidth;
      }),
    );
    const maxLabelWidth = Math.min(rawMaxLabelWidth, Math.floor(sizeColumns * 0.6));
    const optionData = state.visibleOptions.map((option, index) => {
      const isFirstVisibleOption = option.index === state.visibleFromIndex;
      const isLastVisibleOption = option.index === state.visibleToIndex - 1;
      const areMoreOptionsBelow = state.visibleToIndex < options.length;
      const areMoreOptionsAbove = state.visibleFromIndex > 0;
      const i = state.visibleFromIndex + index + 1;
      const isFocused = !isDisabled && state.focusedValue === option.value;
      const isSelected = state.value === option.value;
      const isOptionDisabled = option.disabled === true;
      const checkmarkWidth = isSelected ? 2 : 0;
      let labelText = getTextContent(option.label);
      let label: ReactNode = option.label;
      const availableLabelWidth = maxLabelWidth - 2 - indexWidth - checkmarkWidth;
      if (stringWidth(labelText) > availableLabelWidth) {
        labelText = truncateToWidth(labelText, Math.max(0, availableLabelWidth));
        label = labelText;
      }
      if (typeof label === 'string' && highlightText && label.includes(highlightText)) {
        const labelStr = label;
        const idx = labelStr.indexOf(highlightText);
        label = (
          <>
            {labelStr.slice(0, idx)}
            <Text {...styles.highlightedText()}>{highlightText}</Text>
            {labelStr.slice(idx + highlightText.length)}
          </>
        );
      }
      return {
        option,
        index: i,
        label,
        labelWidth: 2 + indexWidth + stringWidth(labelText) + checkmarkWidth,
        isFocused,
        isSelected,
        isOptionDisabled,
        shouldShowDownArrow: leftoverArrow(areMoreOptionsBelow, isLastVisibleOption),
        shouldShowUpArrow: leftoverArrow(areMoreOptionsAbove, isFirstVisibleOption),
      };
    });

    return leftoverListFrame({
      hostRef: leftoverHostRef,
      moreRowLines,
      // Gold `$e` has no leftover GXt `$e` track.
      // leftover inner `oo` `W=!0` only on leftover Lo (this Select is `$e`).
      scrollBar: leftoverLoOn && scrollBar,
      gxtHeight: leftoverAwareVisible,
      spare: leftoverSpare,
      aboveCount: state.visibleFromIndex,
      belowCount: Math.max(0, options.length - state.visibleToIndex),
      innerHint,
      onJePress: leftoverJePress,
      emptyMessage,
      optionCount: options.length,
      offset: leftoverLineStart,
      visible: leftoverBarVisible,
      total: leftoverLineCount(options),
      onScrollTo: leftoverScrollOn
        ? (offset: number) => {
            state.scrollTo(leftoverLineToNav(options, offset));
          }
        : () => undefined,
      onScrollBy: state.scrollBy,
      jeDropsRef: jePressedRef,
      now: () => clock?.now() ?? Date.now(),
      wheelOn: leftoverWheel,
      shouldDropWheel: leftoverShouldDropWheel,
      scrollViewport: state.scrollViewport,
      onKeyDown: leftoverBindKeyDown,
      onPaste: handlePasteFromOtherRows,
      windowStart: state.visibleFromIndex,
      focusOn: leftoverFocusOn,
      screenReader: leftoverScreenReader,
      nnDt: leftoverNnDt,
      hiddenBelow: leftoverHiddenBelow,
      fttInner: !leftoverLoOn,
      children: optionData.map(data => {
        if (data.option.type === 'input') {
          // Input options not supported in two-column layout
          return null;
        }
        const padding = maxLabelWidth - data.labelWidth;
        const descriptionColor = data.option.descriptionColor as TextProps['color'];

        return leftoverClip(
          data.option,
          <SelectZiOption
            key={String(data.option.value)}
            isFocused={data.isFocused}
            shouldShowDownArrow={data.shouldShowDownArrow}
            shouldShowUpArrow={data.shouldShowUpArrow}
            onClick={optionOnClick(data.option)}
            hoverStyle={hoverStyle}
          >
            <Box flexDirection="row" flexShrink={0}>
              <Text> </Text>
              <Text
                dimColor={data.isOptionDisabled}
                color={
                  data.isOptionDisabled
                    ? undefined
                    : data.isSelected
                      ? 'success'
                      : data.isFocused
                        ? 'suggestion'
                        : (data.option.labelColor as TextProps['color'])
                }
              >
                {!hideIndexes && (
                  <Text dimColor>
                    {(data.option.marker !== undefined ? data.option.marker : `${data.index}.`).padEnd(
                      maxIndexWidth + 2,
                    )}
                  </Text>
                )}
                {data.label}
              </Text>
              {data.isSelected && (
                <Text>
                  {' '}
                  <StatusIcon status="success" />
                </Text>
              )}
              {padding > 0 && <Text>{' '.repeat(padding)}</Text>}
            </Box>
            <Box flexGrow={1} marginLeft={2}>
              <Text
                wrap="wrap"
                dimColor={
                  descriptionColor === undefined && (data.isOptionDisabled || data.option.dimDescription !== false)
                }
                color={
                  data.isOptionDisabled
                    ? descriptionColor
                    : data.isSelected
                      ? 'success'
                      : data.isFocused
                        ? 'suggestion'
                        : descriptionColor
                }
              >
                <Ansi>{data.option.description || ' '}</Ansi>
              </Text>
            </Box>
          </SelectZiOption>,
        );
      }),
    });
  }

  return leftoverListFrame({
    hostRef: leftoverHostRef,
    moreRowLines,
    // Gold `$e` has no leftover GXt `$e` track.
    // leftover inner `oo` `W=!0` only on leftover Lo (this Select is `$e`).
    scrollBar: leftoverLoOn && scrollBar,
    gxtHeight: leftoverAwareVisible,
    spare: leftoverSpare,
    aboveCount: state.visibleFromIndex,
    belowCount: Math.max(0, options.length - state.visibleToIndex),
    innerHint,
    onJePress: leftoverJePress,
    emptyMessage,
    optionCount: options.length,
    offset: leftoverLineStart,
    visible: leftoverBarVisible,
    total: leftoverLineCount(options),
    onScrollTo: leftoverScrollOn
      ? (offset: number) => {
          state.scrollTo(leftoverLineToNav(options, offset));
        }
      : () => undefined,
    onScrollBy: state.scrollBy,
    jeDropsRef: jePressedRef,
    now: () => clock?.now() ?? Date.now(),
    wheelOn: leftoverWheel,
    shouldDropWheel: leftoverShouldDropWheel,
    scrollViewport: state.scrollViewport,
    onKeyDown: leftoverBindKeyDown,
    onPaste: handlePasteFromOtherRows,
    windowStart: state.visibleFromIndex,
    focusOn: leftoverFocusOn,
    screenReader: leftoverScreenReader,
    nnDt: leftoverNnDt,
    hiddenBelow: leftoverHiddenBelow,
    fttInner: !leftoverLoOn,
    children: state.visibleOptions.map((option, index) => {
      // Handle input type options
      if (option.type === 'input') {
        const inputValue = inputValues.has(option.value) ? inputValues.get(option.value)! : option.initialValue || '';

        const isFirstVisibleOption = option.index === state.visibleFromIndex;
        const isLastVisibleOption = option.index === state.visibleToIndex - 1;
        const areMoreOptionsBelow = state.visibleToIndex < options.length;
        const areMoreOptionsAbove = state.visibleFromIndex > 0;

        const i = state.visibleFromIndex + index + 1;

        const isFocused = !isDisabled && state.focusedValue === option.value;
        const isSelected = state.value === option.value;

        return leftoverClip(
          option,
          <SelectInputOption
            key={String(option.value)}
            option={option}
            isFocused={isFocused}
            isSelected={isSelected}
            shouldShowDownArrow={leftoverArrow(areMoreOptionsBelow, isLastVisibleOption)}
            shouldShowUpArrow={leftoverArrow(areMoreOptionsAbove, isFirstVisibleOption)}
            maxIndexWidth={maxIndexWidth}
            index={i}
            hideIndex={hideIndexes}
            extraChromeWidth={inputChromeWidth}
            inputValue={inputValue}
            onInputChange={value => {
              setInputValues(prev => {
                const next = new Map(prev);
                next.set(option.value, value);
                return next;
              });
            }}
            onSubmit={(value: string) => {
              const hasImageAttachments = pastedContents && Object.values(pastedContents).some(c => c.type === 'image');
              if (value.trim() || hasImageAttachments || option.allowEmptySubmitToCancel) {
                onChange?.(option.value);
              } else {
                onCancel?.();
              }
            }}
            onExit={onCancel ? effectiveOnCancel : undefined}
            layout="compact"
            showLabel={inlineDescriptions}
            onOpenEditor={onOpenEditor}
            resetCursorOnUpdate={option.resetCursorOnUpdate}
            onImagePaste={onImagePaste}
            pastedContents={pastedContents}
            onRemoveImage={onRemoveImage}
            imagesSelected={imagesSelected}
            selectedImageIndex={selectedImageIndex}
            onImagesSelectedChange={setImagesSelected}
            onSelectedImageIndexChange={setSelectedImageIndex}
            onClick={optionOnClick(option)}
            hoverStyle={hoverStyle}
          />,
        );
      }

      // Handle text type options
      let label: ReactNode = option.label;

      // Only apply highlight when label is a string
      if (typeof option.label === 'string' && highlightText && option.label.includes(highlightText)) {
        const labelText = option.label;
        const index = labelText.indexOf(highlightText);

        label = (
          <>
            {labelText.slice(0, index)}
            <Text {...styles.highlightedText()}>{highlightText}</Text>
            {labelText.slice(index + highlightText.length)}
          </>
        );
      }

      const isFirstVisibleOption = option.index === state.visibleFromIndex;
      const isLastVisibleOption = option.index === state.visibleToIndex - 1;
      const areMoreOptionsBelow = state.visibleToIndex < options.length;
      const areMoreOptionsAbove = state.visibleFromIndex > 0;

      const i = state.visibleFromIndex + index + 1;

      const isFocused = !isDisabled && state.focusedValue === option.value;
      const isSelected = state.value === option.value;
      const isOptionDisabled = option.disabled === true;

      return leftoverClip(
        option,
        <SelectOption
          key={String(option.value)}
          isFocused={isFocused}
          isSelected={isSelected}
          shouldShowDownArrow={leftoverArrow(areMoreOptionsBelow, isLastVisibleOption)}
          shouldShowUpArrow={leftoverArrow(areMoreOptionsAbove, isFirstVisibleOption)}
          onClick={optionOnClick(option)}
          hoverStyle={hoverStyle}
          description={leftoverNn && !inlineDescriptions ? option.description : undefined}
          icon={option.icon}
          meta={leftoverNn ? leftoverNnFacts(option.meta) : undefined}
          iconWidth={leftoverNn?.iconWidth}
          nameWidth={leftoverNn?.nameWidth}
          factsWidth={leftoverNn?.factsWidth}
        >
          <Box flexDirection="row">
            {!hideIndexes && (
              <Box flexShrink={0}>
                <Text dimColor>
                  {(option.marker !== undefined ? option.marker : `${i}.`).padEnd(maxIndexWidth + 2)}
                </Text>
              </Box>
            )}
            <Text
              dimColor={isOptionDisabled}
              color={isOptionDisabled ? undefined : isSelected ? 'success' : isFocused ? 'suggestion' : undefined}
            >
              {label}
              {inlineDescriptions && option.description && (
                <Text dimColor={isOptionDisabled || option.dimDescription !== false}> {option.description}</Text>
              )}
            </Text>
          </Box>
          {!leftoverNn && !inlineDescriptions && option.description ? (
            <Box flexShrink={99} marginLeft={2}>
              <Text
                wrap="wrap-trim"
                dimColor={isOptionDisabled || option.dimDescription !== false}
                color={isOptionDisabled ? undefined : isSelected ? 'success' : isFocused ? 'suggestion' : undefined}
              >
                <Ansi>{option.description}</Ansi>
              </Text>
            </Box>
          ) : null}
        </SelectOption>,
      );
    }),
  });
}

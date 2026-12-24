import React, { type PropsWithChildren, type Ref } from 'react';
import type { Except } from 'type-fest';
import type { DOMAccessibility, DOMElement } from '../core/dom.js';
import type { ClickEvent } from '../core/events/click-event.js';
import type { FocusEvent } from '../core/events/focus-event.js';
import type { KeyboardEvent } from '../core/events/keyboard-event.js';
import type { MouseActionEvent } from '../core/events/mouse-action-event.js';
import type { PasteEvent } from '../core/events/paste-event.js';
import type { WheelEvent } from '../core/events/wheel-event.js';
import type { Styles } from '../core/styles.js';
import * as warn from '../core/warn.js';

export type Props = Except<Styles, 'textWrap'> & {
  ref?: Ref<DOMElement>;
  /**
   * Tab order index. Nodes with `tabIndex >= 0` participate in
   * Tab/Shift+Tab cycling; `-1` means programmatically focusable only.
   */
  tabIndex?: number;
  /**
   * densable `textEntry`. When true, a single printable key is input, not a shortcut.
   */
  textEntry?: boolean;
  /**
   * Focus this element when it mounts. Like the HTML `autofocus`
   * attribute — the FocusManager calls `focus(node)` during the
   * reconciler's `commitMount` phase.
   */
  autoFocus?: boolean;
  /**
   * densable accessibility bag (`TYr` / aria-* → node.accessibility).
   */
  accessibility?: DOMAccessibility;
  /**
   * densable `aria-preserve-whitespace` shorthand for
   * `accessibility={{ preserveWhitespace: true }}`.
   */
  'aria-preserve-whitespace'?: boolean;
  'aria-hidden'?: boolean;
  'aria-label'?: string;
  'aria-role'?: string;
  'aria-state'?: Record<string, boolean | undefined>;
  /**
   * Fired on left-button click (press + release without drag). Only works
   * inside `<AlternateScreen>` where mouse tracking is enabled — no-op
   * otherwise. The event bubbles from the deepest hit Box up through
   * ancestors; call `event.stopImmediatePropagation()` to stop bubbling.
   */
  onClick?: (event: ClickEvent) => void;
  /** densable `onPointer` — gold `Wl` / DualInk pointer path. */
  onPointer?: (event: MouseActionEvent) => void;
  onFocus?: (event: FocusEvent) => void;
  onFocusCapture?: (event: FocusEvent) => void;
  onBlur?: (event: FocusEvent) => void;
  onBlurCapture?: (event: FocusEvent) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  onKeyDownCapture?: (event: KeyboardEvent) => void;
  /**
   * Official densable: bracketed paste arrives as PasteEvent (not keydown).
   * Ink.dispatchPasteEvent targets the focused node.
   */
  onPaste?: (event: PasteEvent) => void;
  onPasteCapture?: (event: PasteEvent) => void;
  /**
   * densable `onWheel` / `Wd` — SGR wheel. Dispatched via Ink.dispatchWheelEvent
   * (continuous). Only fires when a handler is on this node or an ancestor
   * (`VC` walk); otherwise wheel stays on the InputEvent keybinding path.
   */
  onWheel?: (event: WheelEvent) => void;
  onWheelCapture?: (event: WheelEvent) => void;
  /**
   * Fired when the mouse moves into this Box's rendered rect. Like DOM
   * `mouseenter`, does NOT bubble — moving between children does not
   * re-fire on the parent. Only works inside `<AlternateScreen>` where
   * mode-1003 mouse tracking is enabled.
   */
  onMouseEnter?: () => void;
  /** Fired when the mouse moves out of this Box's rendered rect. */
  onMouseLeave?: () => void;
  /**
   * densable `hoverIgnoresBlankCells` — Vd: hover handlers do not fire on
   * blank cells of this node.
   */
  hoverIgnoresBlankCells?: boolean;
  /**
   * densable `hoverFollowsPaint` — hover enter/leave follows paint even
   * when the hit walk would skip this node.
   */
  hoverFollowsPaint?: boolean;
  /**
   * densable `elementKey` / `elementPlugin` — plugin drawing identity for
   * Ide `keyRows` (cEe yoga walk). Written onto ink-box attributes.
   */
  elementKey?: string;
  elementPlugin?: string;
  /**
   * densable `drawPending` — plugin host has not painted yet. Virtual-scroll
   * height cache must not record 0 while this (or a non-text child) is set.
   */
  drawPending?: boolean;
  /** densable button hotkey stamped for yoga-window digit visibility. */
  hotkey?: string;
  /** Official 2.1.328 (`InputGate`): early-key wait gate on this Box subtree. */
  wait?: DOMElement['wait'];
  /** Official 2.1.328 (`InputGate`): keys exempted from early-key dropping on this Box. */
  no?: DOMElement['no'];
  /** Official 2.1.347 (#571): expanded mouse click/hover hit area without affecting visual layout. */
  hitSlop?: DOMElement['hitSlop'];
};

/**
 * `<Box>` is an essential Ink component to build your layout. It's like `<div style="display: flex">` in the browser.
 */
function Box({
  children,
  flexWrap = 'nowrap',
  flexDirection = 'row',
  flexGrow = 0,
  flexShrink = 1,
  ref,
  tabIndex,
  textEntry,
  autoFocus,
  accessibility: accessibilityProp,
  'aria-preserve-whitespace': ariaPreserveWhitespace,
  'aria-hidden': ariaHidden,
  'aria-label': ariaLabel,
  'aria-role': ariaRole,
  'aria-state': ariaState,
  onClick,
  onPointer,
  onFocus,
  onFocusCapture,
  onBlur,
  onBlurCapture,
  onMouseEnter,
  onMouseLeave,
  hoverIgnoresBlankCells,
  hoverFollowsPaint,
  onKeyDown,
  onKeyDownCapture,
  onPaste,
  onPasteCapture,
  onWheel,
  onWheelCapture,
  elementKey,
  elementPlugin,
  drawPending,
  hotkey,
  wait,
  no,
  hitSlop,
  ...style
}: PropsWithChildren<Props>): React.ReactNode {
  // Warn if spacing values are not integers to prevent fractional layout dimensions
  warn.ifNotInteger(style.margin, 'margin');
  warn.ifNotInteger(style.marginX, 'marginX');
  warn.ifNotInteger(style.marginY, 'marginY');
  warn.ifNotInteger(style.marginTop, 'marginTop');
  warn.ifNotInteger(style.marginBottom, 'marginBottom');
  if (style.marginLeft !== 'auto') {
    warn.ifNotInteger(style.marginLeft, 'marginLeft');
  }
  if (style.marginRight !== 'auto') {
    warn.ifNotInteger(style.marginRight, 'marginRight');
  }
  warn.ifNotInteger(style.padding, 'padding');
  warn.ifNotInteger(style.paddingX, 'paddingX');
  warn.ifNotInteger(style.paddingY, 'paddingY');
  warn.ifNotInteger(style.paddingTop, 'paddingTop');
  warn.ifNotInteger(style.paddingBottom, 'paddingBottom');
  warn.ifNotInteger(style.paddingLeft, 'paddingLeft');
  warn.ifNotInteger(style.paddingRight, 'paddingRight');
  warn.ifNotInteger(style.gap, 'gap');
  warn.ifNotInteger(style.columnGap, 'columnGap');
  warn.ifNotInteger(style.rowGap, 'rowGap');

  const hasAria =
    ariaHidden !== undefined ||
    ariaLabel !== undefined ||
    ariaRole !== undefined ||
    ariaState !== undefined ||
    ariaPreserveWhitespace !== undefined;
  const accessibility: DOMAccessibility | undefined =
    accessibilityProp ??
    (hasAria
      ? {
          ...(ariaHidden !== undefined && { hidden: ariaHidden }),
          ...(ariaLabel !== undefined && { label: ariaLabel }),
          ...(ariaRole !== undefined && { role: ariaRole }),
          ...(ariaState !== undefined && { state: ariaState }),
          ...(ariaPreserveWhitespace !== undefined && { preserveWhitespace: ariaPreserveWhitespace }),
        }
      : undefined);

  return (
    <ink-box
      ref={ref}
      tabIndex={tabIndex}
      {...(textEntry !== undefined && { textEntry })}
      autoFocus={autoFocus}
      accessibility={accessibility}
      onClick={onClick}
      onPointer={onPointer}
      onFocus={onFocus as unknown as (event: React.FocusEvent<Element, Element>) => void}
      onFocusCapture={onFocusCapture as unknown as (event: React.FocusEvent<Element, Element>) => void}
      onBlur={onBlur as unknown as (event: React.FocusEvent<Element, Element>) => void}
      onBlurCapture={onBlurCapture as unknown as (event: React.FocusEvent<Element, Element>) => void}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      hoverIgnoresBlankCells={hoverIgnoresBlankCells}
      hoverFollowsPaint={hoverFollowsPaint}
      onKeyDown={onKeyDown as unknown as (event: React.KeyboardEvent<Element>) => void}
      onKeyDownCapture={onKeyDownCapture as unknown as (event: React.KeyboardEvent<Element>) => void}
      onPaste={onPaste}
      onPasteCapture={onPasteCapture}
      onWheel={onWheel as unknown as (event: React.WheelEvent<Element>) => void}
      onWheelCapture={onWheelCapture as unknown as (event: React.WheelEvent<Element>) => void}
      {...(elementKey !== undefined && { elementKey })}
      {...(elementPlugin !== undefined && { elementPlugin })}
      {...(drawPending ? { drawPending: true } : {})}
      {...(hotkey !== undefined && { hotkey })}
      {...(wait !== undefined && { wait })}
      {...(no !== undefined && { no })}
      {...(hitSlop !== undefined && { hitSlop })}
      style={{
        flexWrap,
        flexDirection,
        flexGrow,
        flexShrink,
        ...style,
        overflowX: style.overflowX ?? style.overflow ?? 'visible',
        overflowY: style.overflowY ?? style.overflow ?? 'visible',
      }}
    >
      {children}
    </ink-box>
  );
}

export default Box;

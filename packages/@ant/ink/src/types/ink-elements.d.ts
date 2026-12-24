// Type declarations for custom Ink JSX elements
// Note: The detailed prop types are defined in ink-jsx.d.ts via React module augmentation.
// This file provides the global JSX namespace fallback declarations.
import type { ReactNode, Ref } from 'react'
import type { ClickEvent } from '../core/events/click-event.js'
import type { FocusEvent } from '../core/events/focus-event.js'
import type { KeyboardEvent } from '../core/events/keyboard-event.js'
import type { MouseActionEvent } from '../core/events/mouse-action-event.js'
import type { PasteEvent } from '../core/events/paste-event.js'
import type { WheelEvent } from '../core/events/wheel-event.js'
import type { Styles, TextStyles } from '../core/styles.js'
import type { DOMAccessibility, DOMElement } from '../core/dom.js'

declare global {
  namespace JSX {
    interface IntrinsicElements {
      'ink-box': {
        ref?: Ref<DOMElement>
        tabIndex?: number
        textEntry?: boolean
        autoFocus?: boolean
        accessibility?: DOMAccessibility
        onClick?: (event: ClickEvent) => void
        onPointer?: (event: MouseActionEvent) => void
        onFocus?: (event: FocusEvent) => void
        onFocusCapture?: (event: FocusEvent) => void
        onBlur?: (event: FocusEvent) => void
        onBlurCapture?: (event: FocusEvent) => void
        onMouseEnter?: () => void
        onMouseLeave?: () => void
        hoverIgnoresBlankCells?: boolean
        hoverFollowsPaint?: boolean
        onKeyDown?: (event: KeyboardEvent) => void
        onKeyDownCapture?: (event: KeyboardEvent) => void
        onPaste?: (event: PasteEvent) => void
        onPasteCapture?: (event: PasteEvent) => void
        onWheel?: (event: WheelEvent) => void
        onWheelCapture?: (event: WheelEvent) => void
        /** densable plugin drawing identity for Ide keyRows (cEe). */
        elementKey?: string
        elementPlugin?: string
        drawPending?: boolean
        hotkey?: string
        wait?: DOMElement['wait']
        no?: DOMElement['no']
        hitSlop?: DOMElement['hitSlop']
        style?: Styles
        stickyScroll?: boolean
        /** Official 2.1.207: default true; false disables non-sticky growth follow. */
        followGrowth?: boolean
        children?: ReactNode
      }
      'ink-text': {
        style?: Styles
        textStyles?: TextStyles
        accessibility?: DOMAccessibility
        onMouseEnter?: () => void
        onMouseLeave?: () => void
        hoverFollowsPaint?: boolean
        children?: ReactNode
      }
      'ink-link': {
        href?: string
        children?: ReactNode
      }
      'ink-raw-ansi': {
        rawText?: string
        rawWidth?: number
        rawHeight?: number
        ref?: unknown
      }
    }
  }
}

export {}

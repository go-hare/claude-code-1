import type { ReactNode, Ref } from 'react'
import type {
  ClickEvent,
  DOMAccessibility,
  DOMElement,
  FocusEvent,
  KeyboardEvent,
  MouseActionEvent,
  PasteEvent,
  Styles,
  TextStyles,
  WheelEvent,
} from '../index.js'

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'ink-box': {
        ref?: Ref<DOMElement>
        tabIndex?: number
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
        elementKey?: string
        elementPlugin?: string
        drawPending?: boolean
        hotkey?: string
        wait?: DOMElement['wait']
        no?: DOMElement['no']
        hitSlop?: DOMElement['hitSlop']
        style?: Styles
        stickyScroll?: boolean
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

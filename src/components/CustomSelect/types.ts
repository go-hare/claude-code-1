import type { TextProps } from '@anthropic/ink'
import type { ReactNode } from 'react'

type BaseOption<T> = {
  description?: string
  dimDescription?: boolean
  descriptionColor?: TextProps['color'] | (string & {})
  label: ReactNode
  value: T
  disabled?: boolean
  /** densable inner oo `Oo` / `Cn(o)?.lines`. */
  lines?: number
  heading?: boolean
  /** densable leftover chrome Un `icon` / `meta`. */
  icon?: ReactNode
  meta?: Array<string | number | boolean>
  /** Official 2.1.321 (#1920): unnumbered collapsible row marker (e.g. More models). */
  marker?: string
  /** Official 2.1.323 (#2095): optional highlight color for option label (e.g. newest model). */
  labelColor?: string
}

export type OptionWithDescription<T = string> =
  | (BaseOption<T> & {
      type?: 'text'
    })
  | (BaseOption<T> & {
      type: 'input'
      onChange: (value: string) => void
      placeholder?: string
      initialValue?: string
      /**
       * Controls behavior when submitting with empty input:
       * - true: calls onChange (treats empty as valid submission)
       * - false (default): calls onCancel (treats empty as cancellation)
       *
       * Also affects initial Enter press: when true, submits immediately;
       * when false, enters input mode first so user can type.
       */
      allowEmptySubmitToCancel?: boolean
      /**
       * When true, always shows the label alongside the input value, regardless of
       * the global inlineDescriptions/showLabel setting. Use this when the label
       * provides important context that should always be visible (e.g., "Yes, and allow...").
       */
      showLabelWithValue?: boolean
      /**
       * Custom separator between label and value when showLabel is true.
       * Defaults to ", ". Use ": " for labels that read better with a colon.
       */
      labelValueSeparator?: string
      /**
       * When true, automatically reset cursor to end of line when:
       * - Option becomes focused
       * - Input value changes
       * This prevents cursor position bugs when the input value updates asynchronously.
       */
      resetCursorOnUpdate?: boolean
      takesPasteFromOtherRows?: boolean
      /**
       * Official 2.1.339 (#48) / 2.1.341 (#242): typing a non-shortcut printable
       * character while any non-input option row is focused jumps focus to this
       * input option and inserts the typed text (used by AskUserQuestion "Other"
       * and ExitPlanMode feedback).
       */
      takesTypingFromOtherRows?: boolean
    })

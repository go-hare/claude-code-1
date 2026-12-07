/**
 * Function hooks submodule: uiResolve
 * Extracted from src/utils/plugins/functionHooksModules.ts.
 */
import {
  UI_RESOLVE_ELEMENT_NAMES,
  UI_SURFACES,
  isEventRecord,
} from './constants.js'
import { holdPress } from './press.js'
import { fhState } from './state.js'

export function flattenUiResolveChildren(input: unknown): unknown[] {
  if (input === undefined || input === null || typeof input === 'boolean') {
    return []
  }
  const out: unknown[] = []
  const stack: unknown[] = [input]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (cur === undefined || cur === null || typeof cur === 'boolean') {
      continue
    }
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i -= 1) {
        stack.push(cur[i])
      }
      continue
    }
    out.push(typeof cur === 'number' ? String(cur) : cur)
  }
  return out
}

function isButtonTextRun(node: unknown): boolean {
  return (
    typeof node === 'string' || (isEventRecord(node) && node.type === 'Text')
  )
}

/**
 * #310 (gold `buttonText` in chunk-9frc3h1r.js): derive absent `<Button>` label
 * from children runs and card image/svg `alt`s.
 */
export function buttonText(
  children: readonly unknown[],
  isCard: boolean,
): string {
  const parts = children.map(child => {
    if (typeof child === 'string') return child
    if (!isEventRecord(child)) return ''
    const childProps = isEventRecord(child.props) ? child.props : undefined
    if (childProps?.display === 'none') return ''
    if (Array.isArray(child.children) && child.children.length > 0) {
      return buttonText(child.children, !isButtonTextRun(child))
    }
    if (isButtonTextRun(child)) return ''
    return String(childProps?.alt ?? '')
  })
  return isCard
    ? parts
        .map(part => part.trim())
        .filter(Boolean)
        .join(' ')
    : parts.join('')
}

const NEGATIVE_MARGIN_KEYS = [
  'margin',
  'marginX',
  'marginY',
  'marginTop',
  'marginBottom',
  'marginLeft',
  'marginRight',
] as const

const BUTTON_ALLOWED_CHILD_TYPES = new Set(['Text', 'Box', 'Image', 'Svg'])

/**
 * #310 (gold `strayInButton` in chunk-9frc3h1r.js): validate children inside a
 * `<Button>` (allowing `Text`, `Box`, `Image`, still `Svg`; refusing interactive
 * `<Svg>` and scrolling/blurred/absolute/negative-margin/hover-display `<Box>`).
 */
export function strayInButton(
  children: readonly unknown[],
): string | undefined {
  for (const child of children) {
    if (typeof child === 'string') continue
    if (!isEventRecord(child)) return 'a child that is no element'
    const type = child.type
    if (typeof type !== 'string') return 'a child that is no element'
    if (type === 'engine') return 'an engine node'
    if (!BUTTON_ALLOWED_CHILD_TYPES.has(type)) {
      return `<${type}>`
    }
    const childProps = isEventRecord(child.props) ? child.props : undefined
    if (type === 'Svg' && childProps?.isInteractive) {
      return 'an interactive <Svg>'
    }
    if (type === 'Box') {
      if (
        childProps?.overflowY === 'scroll' ||
        childProps?.overflowX === 'scroll'
      ) {
        return 'a scrolling <Box>'
      }
      if (childProps?.blur !== undefined && childProps?.blur !== false) {
        return 'a blurred <Box>'
      }
      if (childProps?.position === 'absolute') {
        return 'an absolute <Box>'
      }
      for (const mKey of NEGATIVE_MARGIN_KEYS) {
        const mv = childProps?.[mKey]
        if (typeof mv === 'number' && mv < 0) {
          return 'a <Box> with a negative margin'
        }
      }
      const hoverRec = isEventRecord(child.hover)
        ? child.hover
        : isEventRecord(childProps?.hover)
          ? childProps.hover
          : undefined
      if (hoverRec?.display !== undefined) {
        return 'a <Box> with hover.display'
      }
    }
    if (Array.isArray(child.children)) {
      const stray = strayInButton(child.children)
      if (stray !== undefined) return stray
    }
  }
  return undefined
}

function sanitizeHoverStyleRecord(
  hover: unknown,
): Record<string, unknown> | undefined {
  if (!isEventRecord(hover)) return undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(hover)) {
    if (v === undefined || v === null || typeof v === 'function') continue
    out[k] = v
  }
  return out
}

/**
 * densable `Nr` / surface `elements[name]`: JSX pragma constructors.
 * Do not run Ink here — blit still mounts via `walkUiMounts`.
 */
function uiResolveH(
  name: string,
  props: Record<string, unknown>,
  ...childList: unknown[]
): Record<string, unknown> {
  const flat = flattenUiResolveChildren(childList)
  const node: Record<string, unknown> = { type: name }
  if (Object.keys(props).length > 0) node.props = props
  if (flat.length > 0) node.children = flat
  return node
}

function uiResolveElementNames(surface: string): readonly string[] {
  return Object.hasOwn(UI_SURFACES, surface)
    ? UI_SURFACES[surface as keyof typeof UI_SURFACES]
    : UI_RESOLVE_ELEMENT_NAMES
}

/** densable `ivo` / `du` — freeze table of `(props) => h(name, rest, children)`. */
export function makeUiResolveTable(
  surface: string,
  plugin = '',
): Readonly<Record<string, (props?: Record<string, unknown>) => unknown>> {
  const elements: Record<string, (props?: Record<string, unknown>) => unknown> =
    Object.create(null)
  for (const name of uiResolveElementNames(surface)) {
    elements[name] = Object.freeze((props?: Record<string, unknown>) => {
      const { children, ...rawRest } = (props ?? {}) as {
        children?: unknown
      } & Record<string, unknown>
      const childList = flattenUiResolveChildren(children)
      const rest: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(rawRest)) {
        if (k === 'ref' || v === undefined || v === null) continue
        rest[k] = v
      }
      const takesHover = name === 'Box' || name === 'Text'
      const hover = takesHover
        ? sanitizeHoverStyleRecord(rest.hover)
        : undefined
      if (takesHover) delete rest.hover
      if (name === 'Box' && typeof rest.key === 'number') {
        rest.key = String(rest.key)
      }
      let pressStamp: { plugin: string; handle: number } | undefined
      let keepChildren = true
      if (name === 'Button') {
        const isChildTheLabel =
          rest.label === undefined &&
          childList.length === 1 &&
          typeof childList[0] === 'string'
        const held = isChildTheLabel ? [] : childList
        const isCard = held.length > 0 && !held.every(isButtonTextRun)
        if (rest.label === undefined && childList.length > 0) {
          const derived = buttonText(
            childList,
            !childList.every(isButtonTextRun),
          )
          if (derived !== '' || isChildTheLabel) rest.label = derived
        }
        const key = rest.key ?? (held.length === 0 ? rest.label : rawRest.label)
        if (rest.key === undefined && typeof key === 'string' && key !== '') {
          rest.key = key
        }
        const stray = strayInButton(held)
        if (stray !== undefined) {
          const keySuffix =
            typeof rest.key === 'string' && rest.key !== ''
              ? ` key="${rest.key}"`
              : ''
          throw new Error(
            `JSX element <Button${keySuffix}> holds strings, Text, Box, Image and a still Svg, not ${stray}`,
          )
        }
        if (isCard && (typeof rest.key !== 'string' || rest.key === '')) {
          throw new Error(
            'JSX element <Button> needs a key: its address, what e.element carries at ui.press (the label when absent; a Button of other children than one string has a label or a key)',
          )
        }
        if (typeof rest.onPress === 'function') {
          const onPress = rest.onPress as (event: unknown) => unknown
          delete rest.onPress
          const handle = ++fhState().uiResolvePressCounter
          holdPress(plugin, handle, onPress)
          pressStamp = { plugin, handle }
        }
        keepChildren = true
      } else if (name === 'Progress') {
        if (typeof rest.label !== 'string') {
          throw new Error(
            'JSX element <Progress> needs label, a string (what is being done)',
          )
        }
        if (childList.length > 0) {
          throw new Error(
            'JSX element <Progress> is a leaf: it takes no children',
          )
        }
        keepChildren = false
      } else if (name === 'Select') {
        if (typeof rest.onSelect === 'function') {
          const onSelect = rest.onSelect as (
            value: string,
            event: unknown,
          ) => unknown
          delete rest.onSelect
          const handle = ++fhState().uiResolvePressCounter
          holdPress(plugin, handle, (e: unknown) => {
            const val =
              isEventRecord(e) && typeof e.value === 'string'
                ? e.value
                : String(e ?? '')
            return onSelect(val, e)
          })
          pressStamp = { plugin, handle }
        }
        keepChildren = false
      } else if (name === 'Input') {
        const onInput =
          typeof rest.onInput === 'function'
            ? (rest.onInput as (value: string, event: unknown) => unknown)
            : undefined
        const onSubmit =
          typeof rest.onSubmit === 'function'
            ? (rest.onSubmit as (value: string, event: unknown) => unknown)
            : undefined
        delete rest.onInput
        delete rest.onSubmit
        if (onInput !== undefined || onSubmit !== undefined) {
          const handle = ++fhState().uiResolvePressCounter
          holdPress(plugin, handle, (e: unknown) => {
            if (!isEventRecord(e)) return undefined
            const val = typeof e.value === 'string' ? e.value : ''
            if (e.kind === 'submit') return onSubmit?.(val, e)
            return onInput?.(val, e)
          })
          pressStamp = { plugin, handle }
        }
        keepChildren = false
      } else if (name === 'Markdown') {
        if (typeof rest.onLinkPress === 'function') {
          const onLinkPress = rest.onLinkPress as (
            link: unknown,
            event: unknown,
          ) => unknown
          delete rest.onLinkPress
          const handle = ++fhState().uiResolvePressCounter
          holdPress(plugin, handle, (e: unknown) => {
            if (!isEventRecord(e)) return undefined
            const link = isEventRecord(e.link)
              ? e.link
              : typeof e.href === 'string'
                ? { href: e.href }
                : undefined
            return onLinkPress(link, e)
          })
          pressStamp = { plugin, handle }
        }
        keepChildren = false
      }
      for (const [k, v] of Object.entries(rest)) {
        if (typeof v === 'function') delete rest[k]
      }
      const node = uiResolveH(name, rest, ...(keepChildren ? childList : []))
      if (hover !== undefined) node.hover = hover
      if (pressStamp !== undefined) node.press = pressStamp
      return node
    })
  }
  return Object.freeze(elements)
}

/** densable `svo` / `avo`: a hook may omit a name; it draws a fragment. */
export function fillWithheldUiResolveTable(
  table: unknown,
  surface: string,
  plugin?: string,
): unknown {
  if (!isEventRecord(table)) return table
  const names = uiResolveElementNames(surface)
  const next: Record<string, (props?: Record<string, unknown>) => unknown> =
    Object.create(null)
  const warned = new Set<string>()
  for (const [name, value] of Object.entries(table)) {
    if (typeof value === 'function') {
      next[name] = value as (props?: Record<string, unknown>) => unknown
    }
  }
  for (const name of names) {
    if (typeof next[name] === 'function') continue
    if (!warned.has(name)) {
      warned.add(name)
      const who = plugin !== undefined && plugin !== '' ? `${plugin}: ` : ''
      console.warn(
        `${who}$.ui.resolve: <${name}> was withheld by a ui.resolve hook; it draws a fragment`,
      )
    }
    next[name] = Object.freeze((props?: Record<string, unknown>) => {
      const children = flattenUiResolveChildren(props?.children)
      return {
        type: 'Box',
        props: { flexDirection: 'column' },
        children,
      }
    })
  }
  return Object.freeze(next)
}

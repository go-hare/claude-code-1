/**
 * Bounded incremental serialization & REPL output elision (E3-P1-1).
 *
 * Enforces strict character and depth limits BEFORE/DURING serialization so
 * giant strings, deeply nested trees, or circular structures inside the VM
 * cannot exhaust host memory during `console.log` or script output formatting.
 */
import { types as utilTypes } from 'node:util'
import { REPL_PART_CAP } from '../constants.js'
import { MAX_FORMAT_DEPTH, MAX_LOG_ENTRY_CHARS } from './types.js'

/**
 * Official 2.1.328 (`On`/`Dr`/`REPL_PART_CAP`): cap long output parts at 30,000
 * characters using a 60% head / 40% tail elision so giant outputs don't blow up
 * context.
 */
export function elideReplOutputPart(
  text: string,
  cap: number = REPL_PART_CAP,
): string {
  if (text.length <= cap) return text
  const headLen = Math.floor(cap * 0.6)
  const tailLen = Math.max(0, cap - headLen)
  const omitted = text.length - headLen - tailLen
  return `${text.slice(0, headLen)}\n... [${omitted} characters elided] ...\n${text.slice(text.length - tailLen)}`
}

type BoundedFormatState = {
  chunks: string[]
  len: number
  maxChars: number
  truncated: boolean
  seen: Set<object>
}

function appendBounded(state: BoundedFormatState, text: string): boolean {
  if (state.truncated || text.length === 0) return !state.truncated
  const remaining = state.maxChars - state.len
  if (remaining <= 0) {
    state.truncated = true
    return false
  }
  if (text.length > remaining) {
    state.chunks.push(text.slice(0, remaining))
    state.len = state.maxChars
    state.truncated = true
    return false
  }
  state.chunks.push(text)
  state.len += text.length
  return true
}

function quoteBoundedJsonString(
  str: string,
  maxChars: number,
): {
  text: string
  truncated: boolean
} {
  if (str.length <= maxChars) {
    const quoted = JSON.stringify(str)
    if (quoted.length <= maxChars) {
      return { text: quoted, truncated: false }
    }
    return { text: quoted.slice(0, maxChars), truncated: true }
  }
  const sliced = str.slice(0, maxChars)
  const quoted = JSON.stringify(sliced)
  return {
    text: quoted.length > maxChars ? quoted.slice(0, maxChars) : quoted,
    truncated: true,
  }
}

function writeBoundedJsonValue(
  value: unknown,
  state: BoundedFormatState,
  depth: number,
): void {
  if (state.truncated) return
  if (value === null) {
    appendBounded(state, 'null')
    return
  }
  const t = typeof value
  if (t === 'string') {
    const remaining = Math.max(0, state.maxChars - state.len)
    const { text, truncated } = quoteBoundedJsonString(
      value as string,
      remaining,
    )
    appendBounded(state, text)
    if (truncated) state.truncated = true
    return
  }
  if (t === 'number') {
    appendBounded(
      state,
      Number.isFinite(value as number) ? String(value) : 'null',
    )
    return
  }
  if (t === 'boolean') {
    appendBounded(state, value ? 'true' : 'false')
    return
  }
  if (t === 'bigint') {
    appendBounded(state, `"${String(value)}n"`)
    return
  }
  if (t === 'undefined' || t === 'function' || t === 'symbol') {
    appendBounded(state, 'null')
    return
  }

  const obj = value as object
  // Security (S9a): Refuse to inspect Proxies (their traps can run arbitrary
  // untrusted VM code, loop indefinitely, or fabricate endless nested objects).
  if (utilTypes.isProxy(obj)) {
    appendBounded(state, '"[Proxy]"')
    return
  }
  // Security (S9a): Use internal-slot check (`utilTypes.isDate`) and native
  // `Date.prototype.getTime.call` instead of `Object.prototype.toString` /
  // `obj.getTime()` so untrusted `Symbol.toStringTag` or `.getTime` getters
  // never execute during formatting.
  if (utilTypes.isDate(obj)) {
    try {
      const ms = Date.prototype.getTime.call(obj)
      const iso = Number.isFinite(ms) ? new Date(ms).toISOString() : null
      appendBounded(state, iso !== null ? JSON.stringify(iso) : 'null')
    } catch {
      appendBounded(state, 'null')
    }
    return
  }
  if (state.seen.has(obj)) {
    appendBounded(state, '"[Circular]"')
    return
  }
  if (depth >= MAX_FORMAT_DEPTH) {
    appendBounded(state, '"[MaxDepth]"')
    return
  }

  state.seen.add(obj)
  try {
    const indent = '  '.repeat(depth + 1)
    const closingIndent = '  '.repeat(depth)

    if (Array.isArray(obj)) {
      const arr = obj as unknown[]
      const len = arr.length
      if (len === 0) {
        appendBounded(state, '[]')
        return
      }
      if (!appendBounded(state, '[\n')) return
      for (let i = 0; i < len; i++) {
        if (i > 0 && !appendBounded(state, ',\n')) return
        if (!appendBounded(state, indent)) return
        let elem: unknown
        let isAccessor = false
        try {
          const desc = Object.getOwnPropertyDescriptor(arr, i)
          if (desc === undefined) {
            elem = null
          } else if ('get' in desc || 'set' in desc) {
            isAccessor = true
          } else {
            elem = desc.value
          }
        } catch {
          elem = '[Unreadable]'
        }
        if (isAccessor) {
          appendBounded(state, '"[Getter]"')
        } else {
          writeBoundedJsonValue(elem, state, depth + 1)
        }
        if (state.truncated) return
      }
      appendBounded(state, `\n${closingIndent}]`)
      return
    }

    let keys: string[]
    try {
      keys = Object.keys(obj)
    } catch {
      appendBounded(state, '{}')
      return
    }
    let wroteAny = false
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!
      let propVal: unknown
      let isAccessor = false
      try {
        const desc = Object.getOwnPropertyDescriptor(obj, key)
        if (desc === undefined) {
          continue
        }
        if ('get' in desc || 'set' in desc) {
          isAccessor = true
        } else {
          propVal = desc.value
        }
      } catch {
        propVal = '[Unreadable]'
      }
      if (!isAccessor) {
        const pt = typeof propVal
        if (pt === 'undefined' || pt === 'function' || pt === 'symbol') {
          continue
        }
      }
      if (!wroteAny) {
        if (!appendBounded(state, '{\n')) return
        wroteAny = true
      } else if (!appendBounded(state, ',\n')) {
        return
      }
      if (!appendBounded(state, indent)) return
      const keyRemaining = Math.max(0, state.maxChars - state.len)
      const quotedKey = quoteBoundedJsonString(key, keyRemaining)
      appendBounded(state, quotedKey.text)
      if (quotedKey.truncated) {
        state.truncated = true
        return
      }
      if (!appendBounded(state, ': ')) return
      if (isAccessor) {
        appendBounded(state, '"[Getter]"')
      } else {
        writeBoundedJsonValue(propVal, state, depth + 1)
      }
      if (state.truncated) return
    }
    if (!wroteAny) {
      appendBounded(state, '{}')
    } else {
      appendBounded(state, `\n${closingIndent}}`)
    }
  } finally {
    state.seen.delete(obj)
  }
}

export function formatValueBounded(
  value: unknown,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (value === undefined) return { text: '', truncated: false }
  if (typeof value === 'string') {
    if (value.length <= maxChars) return { text: value, truncated: false }
    return { text: value.slice(0, maxChars), truncated: true }
  }
  const t = typeof value
  if (t === 'bigint' || t === 'symbol' || t === 'function') {
    let raw: string
    try {
      if (t === 'function') {
        raw = utilTypes.isProxy(value)
          ? '[Proxy Function]'
          : Function.prototype.toString.call(value)
      } else if (t === 'symbol') {
        raw = Symbol.prototype.toString.call(value)
      } else {
        raw = BigInt.prototype.toString.call(value)
      }
    } catch {
      raw = '<unprintable>'
    }
    if (raw.length <= maxChars) return { text: raw, truncated: false }
    return { text: raw.slice(0, maxChars), truncated: true }
  }
  const state: BoundedFormatState = {
    chunks: [],
    len: 0,
    maxChars,
    truncated: false,
    seen: new Set<object>(),
  }
  writeBoundedJsonValue(value, state, 0)
  return { text: state.chunks.join(''), truncated: state.truncated }
}

export function formatArgsBounded(
  args: readonly unknown[],
  maxChars: number,
): { text: string; truncated: boolean } {
  const parts: string[] = []
  let used = 0
  let truncated = false
  for (let i = 0; i < args.length; i++) {
    if (i > 0) {
      if (used >= maxChars) {
        truncated = true
        break
      }
      parts.push(' ')
      used += 1
    }
    const remaining = maxChars - used
    if (remaining <= 0) {
      if (args[i] !== undefined) truncated = true
      break
    }
    const formatted = formatValueBounded(args[i], remaining)
    parts.push(formatted.text)
    used += formatted.text.length
    if (formatted.truncated) {
      truncated = true
      break
    }
  }
  return { text: parts.join(''), truncated }
}

export function formatValueForOutput(
  value: unknown,
  maxChars = MAX_LOG_ENTRY_CHARS,
): string {
  const { text, truncated } = formatValueBounded(value, maxChars)
  if (!truncated) return text
  const suffix = '... [truncated]'
  if (maxChars <= suffix.length) return text.slice(0, maxChars)
  return `${text.slice(0, maxChars - suffix.length)}${suffix}`
}

function readSafeDataStringProp(
  obj: object,
  key: string,
  maxChars: number,
): string | undefined {
  let cur: object | null = obj
  for (let hop = 0; hop < 4 && cur !== null; hop++) {
    if (utilTypes.isProxy(cur)) return undefined
    let desc: PropertyDescriptor | undefined
    try {
      desc = Object.getOwnPropertyDescriptor(cur, key)
    } catch {
      return undefined
    }
    if (desc !== undefined) {
      if ('get' in desc || 'set' in desc) return undefined
      if (typeof desc.value !== 'string') return undefined
      return desc.value.length > maxChars
        ? desc.value.slice(0, maxChars)
        : desc.value
    }
    try {
      cur = Object.getPrototypeOf(cur)
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Security (M1): Safely format any thrown value (host Error, reconstructed VM
 * Error, or raw VM object/Proxy) without EVER invoking user-defined getters,
 * Proxy traps, or `toString()` / `[Symbol.toPrimitive]` methods.
 */
export function formatThrownValueSafe(
  err: unknown,
  maxChars = MAX_LOG_ENTRY_CHARS,
): string {
  if (err === undefined) return 'undefined'
  if (err === null) return 'null'
  if (typeof err === 'string') {
    return err.length > maxChars ? err.slice(0, maxChars) : err
  }
  const t = typeof err
  if (t === 'number' || t === 'boolean' || t === 'bigint') {
    return String(err)
  }
  if (t === 'symbol') {
    try {
      return Symbol.prototype.toString.call(err)
    } catch {
      return '<unprintable thrown value>'
    }
  }
  if (t === 'function') {
    return (
      formatValueBounded(err, maxChars).text || '<unprintable thrown value>'
    )
  }
  const obj = err as object
  if (utilTypes.isProxy(obj)) {
    return '[Proxy]'
  }
  if (utilTypes.isNativeError(obj)) {
    const errName = readSafeDataStringProp(obj, 'name', 256)
    const errMsg = readSafeDataStringProp(obj, 'message', maxChars)
    const resolvedName = errName && errName.length > 0 ? errName : 'Error'
    const resolvedMsg = errMsg ?? ''
    if (resolvedName !== 'Error') {
      return resolvedMsg ? `${resolvedName}: ${resolvedMsg}` : resolvedName
    }
    return resolvedMsg
  }
  const dataName = readSafeDataStringProp(obj, 'name', 256)
  const dataMsg = readSafeDataStringProp(obj, 'message', maxChars)
  if (dataName !== undefined || dataMsg !== undefined) {
    const resolvedName = dataName && dataName.length > 0 ? dataName : 'Error'
    const resolvedMsg = dataMsg ?? ''
    if (resolvedName !== 'Error') {
      return resolvedMsg ? `${resolvedName}: ${resolvedMsg}` : resolvedName
    }
    return resolvedMsg
  }
  try {
    if (
      Object.getPrototypeOf(obj) === null &&
      Object.getOwnPropertyNames(obj).length === 0 &&
      Object.getOwnPropertySymbols(obj).length === 0
    ) {
      return '<unprintable thrown value>'
    }
  } catch {
    return '<unprintable thrown value>'
  }
  return formatValueBounded(obj, maxChars).text || '<unprintable thrown value>'
}

/**
 * Official 2.1.332 (#89) tool-search description constants (`Cu`, `vu`, `qi`,
 * `Iu`, `Mu`, `Ki`, `Lu` in `chunk-5ej2kk40.js`).
 */
export const CODE_MODE_SEARCH_TOOLS_LIMITS = {
  defaultLimit: 8,
  maxLimit: 25,
  shortDescChars: 160,
  multiMatchDescBudget: 8_000,
  mcpFloorChars: 280,
  mcpMaxDescChars: 20_000,
  builtinMaxDescChars: 4_000,
} as const

/**
 * Official 2.1.332 (#89, `zu` in `chunk-5ej2kk40.js`): show long MCP tool
 * descriptions whole where they fit inside the search budget (or floor of 280
 * chars), falling back to a clear `describeTool(name)` hint when truncated.
 */
export function formatCodeModeSearchToolAbout(
  isMcp: boolean,
  description: string,
  remainingBudget: number,
): string {
  const { shortDescChars, mcpFloorChars } = CODE_MODE_SEARCH_TOOLS_LIMITS
  if (!isMcp) {
    const firstLine = description.trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
    return firstLine.length <= shortDescChars
      ? firstLine
      : `${firstLine.slice(0, shortDescChars)}\u2026`
  }
  const normalized = description.trim().replace(/\s+/g, ' ')
  if (normalized.length <= Math.max(remainingBudget, mcpFloorChars)) {
    return normalized
  }
  const head = normalized.slice(0, shortDescChars)
  return `${head}\u2026 The description has ${normalized.length - head.length} more characters. Read them with describeTool(name) before a call.`
}

/**
 * Official 2.1.332 (#89): cap `describeTool()` description at `Ki` (20,000)
 * for MCP tools and `Lu` (4,000) for built-in tools.
 */
export function formatCodeModeDescribeToolDescription(
  isMcp: boolean,
  description: string,
): string {
  const cap = isMcp
    ? CODE_MODE_SEARCH_TOOLS_LIMITS.mcpMaxDescChars
    : CODE_MODE_SEARCH_TOOLS_LIMITS.builtinMaxDescChars
  return description.length <= cap
    ? description
    : `${description.slice(0, cap)}\u2026`
}

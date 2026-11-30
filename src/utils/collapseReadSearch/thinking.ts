import stripAnsi from 'strip-ansi'
import { wrapText } from '@anthropic/ink'
import type { MessageContent, RenderableMessage } from '../../types/message.js'
import { getFirstContentItem } from './contentHelpers.js'

/** densable `U1t` / `gMr`. */
const LEFTOVER_NARRATION_KIND = 'narration'
const LEFTOVER_PB_FIELD_OUTER = 2
const LEFTOVER_PB_FIELD_MID = 1
const LEFTOVER_PB_FIELD_KIND = 8
const leftoverSignatureUtf8 = new TextDecoder('utf-8', { ignoreBOM: true })
const leftoverJleCache = new WeakMap<object, string | undefined>()

function leftoverProtobufVarint(
  bytes: Uint8Array,
  offset: number,
): { value: number; next: number } | undefined {
  let value = 0
  let scale = 1
  for (let i = 0; i < 10; i++) {
    const at = offset + i
    if (at >= bytes.length) return
    const b = bytes[at]!
    value += (b & 127) * scale
    if ((b & 128) === 0) return { value, next: at + 1 }
    scale *= 128
  }
}

function leftoverProtobufBytes(
  bytes: Uint8Array,
  field: number,
): Uint8Array | undefined {
  let offset = 0
  while (offset < bytes.length) {
    const tag = leftoverProtobufVarint(bytes, offset)
    if (tag === undefined) return
    const wire = tag.value & 7
    const number = Math.floor(tag.value / 8)
    offset = tag.next
    switch (wire) {
      case 0: {
        const skip = leftoverProtobufVarint(bytes, offset)
        if (skip === undefined) return
        offset = skip.next
        break
      }
      case 1:
        if (offset + 8 > bytes.length) return
        offset += 8
        break
      case 2: {
        const len = leftoverProtobufVarint(bytes, offset)
        if (len === undefined || len.value > bytes.length - len.next) return
        offset = len.next
        const end = offset + len.value
        const payload = bytes.subarray(offset, end)
        offset = end
        if (number === field) return payload
        break
      }
      case 5:
        if (offset + 4 > bytes.length) return
        offset += 4
        break
      default:
        return
    }
  }
}

function leftoverClassifyThinkingSignature(
  signature: string,
): string | undefined {
  let decoded: string
  try {
    decoded = atob(signature)
  } catch {
    return
  }
  const bytes = new Uint8Array(decoded.length)
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
  const outer = leftoverProtobufBytes(bytes, LEFTOVER_PB_FIELD_OUTER)
  if (outer === undefined) return
  const mid = leftoverProtobufBytes(outer, LEFTOVER_PB_FIELD_MID)
  if (mid === undefined) return
  const kind = leftoverProtobufBytes(mid, LEFTOVER_PB_FIELD_KIND)
  if (kind === undefined) return
  return leftoverSignatureUtf8.decode(kind)
}

/**
 * densable `jle` — thinking signature classifies as narration.
 * Gold `H1t` / `sjo=2` `ijo=1` `ajo=8` `U1t="narration"`.
 */
export function leftoverJle(block: object): boolean {
  try {
    const typed = block as { type?: unknown; signature?: unknown }
    if (typed.type !== 'thinking' || typeof typed.signature !== 'string') {
      return false
    }
    let kind: string | undefined
    if (leftoverJleCache.has(block)) kind = leftoverJleCache.get(block)
    else {
      kind = leftoverClassifyThinkingSignature(typed.signature)
      leftoverJleCache.set(block, kind)
    }
    return kind === LEFTOVER_NARRATION_KIND
  } catch {
    return false
  }
}

/** densable `Tut` — non-blank thinking + leftoverJle. */
export function leftoverTut(block: {
  thinking?: string
  type?: string
  signature?: string
}): boolean {
  return !!block.thinking?.trim() && leftoverJle(block)
}

/** densable `xut` / `jLt` — assistant content[0] is leftoverTut. */
export function leftoverXut(msg: RenderableMessage): boolean {
  if (msg.type !== 'assistant') return false
  const n = getFirstContentItem(msg.message?.content)
  if (
    n?.type !== 'thinking' ||
    typeof (n as { thinking?: unknown }).thinking !== 'string' ||
    typeof (n as { signature?: unknown }).signature !== 'string'
  ) {
    return false
  }
  return leftoverTut(n as { thinking: string; type: string; signature: string })
}

/**
 * densable `Spn` — only non-blank thinking becomes `$e`.
 * Gold: `n?.type!=="thinking"||!n.thinking` then `s.blank` (`trim()===""`) return.
 * Empty / whitespace thinking is leftoverDve skippable, not Thought-for.
 */
export type LeftoverSpnMemo = {
  thinking: string
  blank: boolean
  summary: string | undefined
}

const leftoverSpnMemo = new WeakMap<object, LeftoverSpnMemo>()

export function leftoverSpn(
  msg: RenderableMessage,
): { message: RenderableMessage; memo: LeftoverSpnMemo } | undefined {
  if (msg.type !== 'assistant') return
  const n = getFirstContentItem(msg.message?.content)
  if (n?.type !== 'thinking') return
  const thinking =
    typeof (n as { thinking?: unknown }).thinking === 'string'
      ? (n as { thinking: string }).thinking
      : ''
  if (!thinking) return
  let s = leftoverSpnMemo.get(msg)
  if (s === undefined || s.thinking !== thinking) {
    s = { thinking, blank: thinking.trim() === '', summary: undefined }
    leftoverSpnMemo.set(msg, s)
  }
  if (s.blank) return
  return { message: msg, memo: s }
}

/**
 * densable `DVe` — skippable thinking/redacted that is not leftoverXut.
 * Gold: `thinking||redacted_thinking` then `!xut(e)`.
 */
export function leftoverDve(msg: RenderableMessage): boolean {
  if (msg.type !== 'assistant') return false
  const n = getFirstContentItem(msg.message?.content)
  if (n?.type === 'thinking' || n?.type === 'redacted_thinking') {
    return !leftoverXut(msg)
  }
  return false
}

/** densable jVn — cap absorbed thinking delta at 10 minutes. */
export const THOUGHT_FOR_MS_CAP = 600_000

/** densable Io `Mb` — `pc` hold-then-clear after `$s` drops the summary. */
export const LEFTOVER_SS_HOLD_MS = 3000

/** densable `tn` — `Bun.stripANSI` (falls back to `strip-ansi` on Node.js). */
function leftoverTn(s: string): string {
  return typeof Bun !== 'undefined' ? Bun.stripANSI(s) : stripAnsi(s)
}

/**
 * densable `Tr` — `t.replace(qee,"").replace(/\s+/g," ").trim()`.
 * Gold absorb: `memo.summary??=Tr(tn(memo.thinking))`.
 */
export function leftoverTr(s: string): string {
  let out = leftoverTn(s)
  let cleaned = ''
  for (const ch of out) {
    const code = ch.charCodeAt(0)
    if (
      code <= 8 ||
      (code >= 14 && code <= 31) ||
      (code >= 127 && code <= 159)
    ) {
      continue
    }
    cleaned += ch
  }
  return cleaned.replace(/\s+/g, ' ').trim()
}

/**
 * densable `Jg` — strip cc-memory tags. Gold hx first step is `h=Jg(m)`, not Tr.
 * Gold `Zs` / `Js` / `Qs` / `Rn`.
 */
const LEFTOVER_CC_MEMORY_NAMES = [
  'cc-memory',
  'cc_memory',
  'ccmemory',
  'CC-MEMORY',
  'CC_MEMORY',
  'CCMEMORY',
]
const LEFTOVER_JG_TAG = new RegExp(
  `</?(?:${LEFTOVER_CC_MEMORY_NAMES.join('|')})(?=[\\s/>])[^>]{0,1024}>`,
  'g',
)

export function leftoverJg(s: string): string {
  return s.replace(LEFTOVER_JG_TAG, '')
}

/** densable Io `yb=5` `bb=10` — hx wrap cap. */
export const LEFTOVER_HX_GUTTER = 5
export const LEFTOVER_HX_MAX_LINES = 10

/**
 * densable Io `hx(m,l,p)` — first `h=Jg(m)`, then `cm(h,l,"wrap")`.
 * Grapheme peel is gold `codePointAt(y.length-2)>65535?-2:-1`.
 */
export function leftoverHx(
  text: string,
  width: number,
  maxLines: number,
): string {
  const h = leftoverJg(text)
  if (width < 1) return h
  const lines = wrapText(h, width, 'wrap').split('\n')
  if (lines.length <= maxLines) return h
  let y = lines.slice(0, maxLines).join('').replace(/\s+/g, ' ').trim()
  while (y.length > 0) {
    const probeLines = wrapText(`${y}…`, width, 'wrap').split('\n').length
    if (probeLines <= maxLines) break
    const cp = y.length > 1 ? y.codePointAt(y.length - 2) : undefined
    y = y.slice(0, cp !== undefined && cp > 65535 ? -2 : -1)
  }
  return `${y.trimEnd()}…`
}

/**
 * densable Io `Zc` — live Thought clock.
 * `C=R!==null?l+min(jVn,max(0,now-max(R,p))):l` then `max(1000,C)`.
 * `startedAt` is gold `Hhr` thinkingStartedAt; null → folded `max(1000,baseMs)`.
 */
export function leftoverZcMs(
  baseMs: number,
  lastThinkingAtMs: number,
  now: number,
  startedAt: number | null,
): number {
  const live =
    startedAt !== null
      ? baseMs +
        Math.min(
          THOUGHT_FOR_MS_CAP,
          Math.max(0, now - Math.max(startedAt, lastThinkingAtMs)),
        )
      : baseMs
  return Math.max(1000, live)
}

/**
 * densable Io last thinking stamp — walk group messages from the end.
 * Gold: `Nf.message.content[0]?.type==="thinking"` then `Date.parse(Nf.timestamp)`.
 */
export function leftoverLastThinkingAtMs(
  messages: Array<{
    type?: string
    timestamp?: string
    message?: { content?: unknown }
  }>,
): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.type !== 'assistant') continue
    const content = getFirstContentItem(
      msg.message?.content as MessageContent | undefined,
    )
    if (content?.type !== 'thinking') continue
    const at = Date.parse(
      typeof msg.timestamp === 'string' ? msg.timestamp : '',
    )
    if (Number.isFinite(at)) return at
  }
  return 0
}

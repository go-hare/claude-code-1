import {
  type ChangeObject,
  type StructuredPatchHunk,
  structuredPatch as diffStructuredPatch,
} from 'diff'
import { logEvent } from 'src/services/analytics/index.js'
import type { FileEdit } from 'src/tools/FileEditTool/types.js'
import { getLocCounter } from '../bootstrap/state.js'
import { addToTotalLinesChanged } from '../cost-tracker.js'
import { count } from './array.js'
import { convertLeadingTabsToSpaces } from './file.js'

export const CONTEXT_LINES = 3
export const DIFF_TIMEOUT_MS = 5_000
const TOOL_RESULT_MAX_SEARCH_STEPS = 268_435_456

export type FastDiffOptions = {
  maxEditLength?: number
  timeout?: number
  maxSearchSteps?: number
  skipsSearchOfUnshared?: boolean
}

export type FastStructuredPatchOptions = FastDiffOptions & {
  context: number
}

export type FastDiffChange = {
  count: number
  added: boolean
  removed: boolean
  value: string
}

type MatchRun = {
  oldEnd: number
  newEnd: number
  length: number
}

type SearchState = {
  round: number
  firstSlot: number
  slotLimit: number
  steps: number
  matched: number
  reach: Int32Array
}

type BitBuffer = {
  bits: Int32Array
  used: number
  rows: number[]
}

type BunDiffApi = {
  words(
    oldStr: string,
    newStr: string,
    opts?: { maxEditLength?: number },
  ): FastDiffChange[] | undefined
  lines(
    oldStr: string,
    newStr: string,
    opts?: { maxEditLength?: number },
  ): FastDiffChange[] | undefined
  hunks(
    oldStr: string,
    newStr: string,
    opts?: { maxEditLength?: number; context?: number },
  ): StructuredPatchHunk[] | undefined
}

const BUN_COST_SCALE = typeof Bun === 'undefined' ? 0 : 0.035
const REENCODE_MIN_STEPS = 10_000
const REENCODE_MS_RATE = 30_000
const MAX_BIT_WORDS = 134_217_728
const BUN_DIFF_MAX_TOKENS = 65_536
const NO_NEWLINE_MARKER = '\\ No newline at end of file'
const PREFIX_MIN_STEP = 128

function countChar(str: string, ch: string): number {
  let total = 0
  let idx = -1
  while ((idx = str.indexOf(ch, idx + 1)) !== -1) {
    total++
  }
  return total
}

function roundCost(
  state: { round: number; slotLimit: number; matched: number },
  prevFirstSlot: number,
): number {
  const width = Math.min(state.round - 1, state.slotLimit) - prevFirstSlot + 1
  const half = Math.max(0, Math.min(width, (state.round >> 1) - prevFirstSlot))
  return (
    (half > 0 ? 80 : 0) +
    half * (115 + BUN_COST_SCALE * width) +
    (width - half) * 30 +
    state.matched * 3
  )
}

function totalEditCost(edits: number, tokens: number): number {
  const tri = (edits * (edits + 1)) / 2
  const quad = (tri * (2 * edits + 1)) / 3
  return (
    edits * 80 +
    (tri / 2) * 145 +
    (quad / 2) * BUN_COST_SCALE +
    2 * edits * tokens * 3
  )
}

function searchBudget(opts: FastDiffOptions): number {
  return opts.maxSearchSteps === undefined
    ? ((opts.timeout ?? Infinity) + 1) * 1_000_000
    : Infinity
}

function stepsForEdits(edits: number): number {
  return (edits * (edits + 3)) / 2
}

function fitsWithinBudget(
  edits: number,
  tokens: number,
  opts: FastDiffOptions,
): boolean {
  return (
    edits <= (opts.maxEditLength ?? Infinity) &&
    0 <= (opts.timeout ?? Infinity) &&
    stepsForEdits(edits) <= (opts.maxSearchSteps ?? Infinity) &&
    totalEditCost(edits, tokens) <= searchBudget(opts)
  )
}

function createSearchState(): SearchState {
  return {
    round: 0,
    firstSlot: 0,
    slotLimit: Infinity,
    steps: -1,
    matched: 0,
    reach: new Int32Array(8),
  }
}

function growInt32Array(arr: Int32Array, newLength: number): Int32Array {
  const next = new Int32Array(newLength)
  next.set(arr)
  return next
}

function commonRunLength<T>(
  oldSeq: ArrayLike<T>,
  newSeq: ArrayLike<T>,
  oldStart: number,
  newStart: number,
): number {
  const limit = Math.min(oldSeq.length - oldStart, newSeq.length - newStart)
  let matched = 0
  while (
    matched < limit &&
    oldSeq[oldStart + matched] === newSeq[newStart + matched]
  ) {
    matched++
  }
  return matched
}

function encodeTokens<T>(seq: ArrayLike<T>, dict: Map<T, number>): Int32Array {
  const out = new Int32Array(seq.length)
  for (let i = 0; i < seq.length; i++) {
    out[i] = dict.get(seq[i]!) ?? -1
  }
  return out
}

function skipUnsharedSearch(
  oldIds: Int32Array,
  newIds: Int32Array,
): MatchRun[] | undefined {
  const minLen = Math.min(oldIds.length, newIds.length)
  const prefix = commonRunLength(oldIds, newIds, 0, 0)
  let suffix = 0
  while (
    prefix + suffix < minLen &&
    oldIds[oldIds.length - suffix - 1] === newIds[newIds.length - suffix - 1]
  ) {
    suffix++
  }
  const seen = new Uint8Array(minLen)
  for (const id of oldIds.subarray(prefix, oldIds.length - suffix)) {
    if (id >= 0 && id < minLen) seen[id] = 1
  }
  if (newIds.subarray(prefix).some(id => id >= 0 && seen[id] === 1)) {
    return undefined
  }
  for (const id of oldIds.subarray(oldIds.length - suffix)) {
    if (id >= 0 && id < minLen) seen[id] = 1
  }
  return newIds
    .subarray(prefix, newIds.length - suffix)
    .some(id => id >= 0 && seen[id] === 1)
    ? undefined
    : [
        { oldEnd: prefix, newEnd: prefix, length: prefix },
        { oldEnd: oldIds.length, newEnd: newIds.length, length: suffix },
      ]
}

function matchSharedInOrder(
  oldIds: Int32Array,
  newIds: Int32Array,
): { matches: MatchRun[]; edits: number; pairs: number } | undefined {
  const size = Math.min(oldIds.length, newIds.length) + 1
  const oldFreq = new Int32Array(size)
  const newFreq = new Int32Array(size)
  for (const id of oldIds) {
    oldFreq[id + 1] = (oldFreq[id + 1] ?? 0) + 1
  }
  for (const id of newIds) {
    newFreq[id + 1] = (newFreq[id + 1] ?? 0) + 1
  }
  const matches: MatchRun[] = []
  let matchedTotal = 0
  let pairs = 0
  let oi = 0
  let ni = 0
  for (;;) {
    while (oi < oldIds.length && !newFreq[(oldIds[oi] ?? -1) + 1]) oi++
    while (ni < newIds.length && !oldFreq[(newIds[ni] ?? -1) + 1]) ni++
    const run = commonRunLength(oldIds, newIds, oi, ni)
    for (let end = oi + run; oi < end; oi++) {
      pairs += newFreq[(oldIds[oi] ?? -1) + 1] ?? 0
    }
    ni += run
    matchedTotal += run
    const done = oi === oldIds.length && ni === newIds.length
    if (run === 0 && !done) return undefined
    matches.push({ oldEnd: oi, newEnd: ni, length: run })
    if (done) {
      return {
        matches,
        edits: oldIds.length + newIds.length - 2 * matchedTotal,
        pairs,
      }
    }
  }
}

function stepInt32Batch(
  state: SearchState,
  bits: Int32Array,
  rowBase: number,
  oldIds: Int32Array,
  newIds: Int32Array,
  slot: number,
  maxSlot: number,
  prevReach: number,
): number {
  const { reach, round } = state
  let matched = 0
  let prev = prevReach
  let curSlot = slot
  const oldLen = oldIds.length
  const newLen = newIds.length
  let stop = false
  while (curSlot < maxSlot && !stop) {
    const wordIdx = (rowBase + curSlot) >> 5
    const wordEnd = Math.min(maxSlot, ((wordIdx + 1) << 5) - rowBase) | 0
    let wordBits = 0
    for (
      let diag = (round - 2 * curSlot) | 0;
      curSlot < wordEnd;
      curSlot++, diag = (diag - 2) | 0
    ) {
      const cur = reach[curSlot]!
      const mask = (cur - prev - 1) >> 31
      let x = (cur + ((prev + 1 - cur) & mask)) | 0
      if (x >= oldLen || ((x + diag) | 0) >= newLen) {
        stop = true
        break
      }
      if (oldIds[x] === newIds[(x + diag) | 0]) {
        const startX = x
        const bound = Math.min(oldLen, newLen - diag) | 0
        do {
          x = (x + 1) | 0
        } while (x < bound && oldIds[x] === newIds[(x + diag) | 0])
        if (x === bound) {
          stop = true
          break
        }
        matched += x - startX
      }
      wordBits |= (mask + 1) << (rowBase + curSlot)
      reach[curSlot] = x
      prev = cur
    }
    bits[wordIdx] = (bits[wordIdx] ?? 0) | wordBits
  }
  state.matched += matched
  reach[reach.length - 1] = prev
  return curSlot
}

function advanceMyersRound<T>(
  state: SearchState,
  bitBuf: BitBuffer,
  oldSeq: ArrayLike<T>,
  newSeq: ArrayLike<T>,
  tailGen?: Generator<void, void, unknown>,
): boolean {
  const { round, firstSlot, reach } = state
  const maxSlot = Math.min(round, state.slotLimit)
  const startWord = bitBuf.used >> 5
  const endWord = startWord + ((maxSlot - firstSlot) >> 5) + 1
  if (endWord > bitBuf.bits.length) {
    bitBuf.bits = growInt32Array(
      bitBuf.bits,
      endWord < MAX_BIT_WORDS >> 8
        ? 2 * endWord
        : endWord + (MAX_BIT_WORDS >> 5),
    )
  }
  const { bits } = bitBuf
  bits.fill(0, startWord, endWord)
  const rowBase = bitBuf.used - firstSlot
  bitBuf.rows[round] = rowBase
  bitBuf.used = endWord << 5
  state.matched = 0
  let prev = firstSlot > 0 ? reach[firstSlot - 1]! : -1
  for (let slot = firstSlot; slot <= maxSlot; slot++) {
    if (oldSeq instanceof Int32Array && newSeq instanceof Int32Array) {
      slot = stepInt32Batch(
        state,
        bits,
        rowBase,
        oldSeq,
        newSeq,
        slot,
        maxSlot,
        prev,
      )
      prev = reach[reach.length - 1]!
    }
    const cur = reach[slot]!
    let x = prev + 1
    if (prev < cur) {
      x = cur
      bits[(rowBase + slot) >> 5]! |= 1 << (rowBase + slot)
    }
    prev = cur
    state.matched -= x
    const diag = round - 2 * slot
    let oldDone: boolean
    let newDone: boolean
    do {
      x += commonRunLength(oldSeq, newSeq, x, x + diag)
      oldDone = x === oldSeq.length
      newDone = x + diag === newSeq.length
    } while (oldDone !== newDone && tailGen?.next().done === false)
    if (oldDone && newDone) return true
    state.matched += x
    reach[slot] = x
    if (newDone) {
      state.firstSlot = slot + 1
    } else if (oldDone) {
      state.slotLimit = slot
      break
    }
  }
  if (maxSlot + 3 > reach.length) {
    state.reach = growInt32Array(reach, 2 * reach.length)
  }
  state.reach[maxSlot + 1] = -1
  state.steps += Math.min(maxSlot, state.slotLimit) - firstSlot + 1
  state.round++
  return false
}

/**
 * Gold 334 `v` (`chunk-fcjxxw9t.js` #310): Myers O(ND) diff with bit-packed
 * trace, Int32Array token re-encoding, unshared-skip, and in-order shortcut.
 */
function myersDiff<T>(
  oldSeq: ArrayLike<T>,
  newSeq: ArrayLike<T>,
  opts: FastDiffOptions,
  extra?: { steps?: Generator<void, void, unknown>; size?: number },
): MatchRun[] | undefined {
  const { maxEditLength, timeout, maxSearchSteps = Infinity } = opts
  const tailGen = extra?.steps
  const startMs = Date.now()
  const deadline = startMs + (timeout ?? Infinity)
  let budget = searchBudget(opts)
  let a: ArrayLike<T | number> = oldSeq
  let b: ArrayLike<T | number> = newSeq
  const state = createSearchState()
  const checkpoints: SearchState[] = [createSearchState()]
  const bitBuf: BitBuffer = { bits: new Int32Array(4), used: 0, rows: [] }

  for (
    let prevFirst = 0;
    !advanceMyersRound(state, bitBuf, a, b, tailGen);
    prevFirst = state.firstSlot
  ) {
    const now = Date.now()
    if (
      !(state.round <= (maxEditLength ?? Infinity) && now <= deadline) ||
      (budget -= roundCost(state, prevFirst)) < 0
    ) {
      return undefined
    }
    const width = Math.min(state.round, state.slotLimit) - state.firstSlot + 1
    const nextSteps = state.steps + width
    const threshold =
      REENCODE_MIN_STEPS +
      8 * (oldSeq.length + newSeq.length) +
      (extra?.size ?? 0)
    if (
      a === oldSeq &&
      (nextSteps > Math.min(maxSearchSteps, threshold) ||
        (now - startMs - 1) * REENCODE_MS_RATE > threshold)
    ) {
      while (tailGen?.next().done === false) {
        // flush remaining tail before integer encoding
      }
      const smaller = oldSeq.length < newSeq.length ? oldSeq : newSeq
      const dict = new Map<T, number>()
      for (let i = 0; i < smaller.length; i++) {
        dict.set(smaller[i]!, i)
      }
      const encodedOld: Int32Array = encodeTokens(oldSeq, dict)
      const encodedNew: Int32Array = encodeTokens(newSeq, dict)
      a = encodedOld
      b = encodedNew
      const unshared =
        opts.skipsSearchOfUnshared && skipUnsharedSearch(encodedOld, encodedNew)
      if (unshared) {
        const kept = unshared[0]!.length + unshared[1]!.length
        const remOld = oldSeq.length - kept
        const remNew = newSeq.length - kept
        return remOld * remNew > maxSearchSteps ||
          remOld + remNew > (maxEditLength ?? Infinity)
          ? undefined
          : unshared
      }
      const ordered =
        nextSteps <= maxSearchSteps &&
        matchSharedInOrder(encodedOld, encodedNew)
      if (
        ordered &&
        state.round < ordered.edits &&
        ordered.edits <= (maxEditLength ?? Infinity) &&
        stepsForEdits(ordered.edits) <= maxSearchSteps
      ) {
        let remBudget = budget
        for (
          let k = state.round;
          k < ordered.edits && remBudget >= 0 && remBudget < Infinity;
          k++
        ) {
          const matched = k === state.round ? ordered.pairs : 0
          remBudget -= roundCost(
            { round: k + 1, slotLimit: Infinity, matched },
            0,
          )
        }
        if (remBudget >= 0 && Date.now() <= deadline) {
          return ordered.matches
        }
      }
    }
    if (nextSteps > maxSearchSteps) return undefined
    if (bitBuf.used + width > MAX_BIT_WORDS) {
      checkpoints.push({ ...state, reach: state.reach.slice() })
      bitBuf.used = 0
    }
  }

  const dirs = new Uint8Array(state.round + 1)
  let slot = (state.round + oldSeq.length - newSeq.length) / 2
  for (let r = state.round; r > 0; ) {
    const cp = checkpoints.pop()!
    const stopRound = Math.max(1, cp.round)
    if (r < state.round) {
      bitBuf.used = 0
      while (cp.round <= r) {
        advanceMyersRound(cp, bitBuf, a, b)
        if (Date.now() > deadline) return undefined
      }
    }
    for (; r >= stopRound; r--) {
      const bitPos = (bitBuf.rows[r] ?? 0) + slot
      const bit = ((bitBuf.bits[bitPos >> 5] ?? 0) >> bitPos) & 1
      dirs[r] = bit
      slot -= 1 - bit
    }
  }

  const runs: MatchRun[] = []
  let oi = 0
  let ni = 0
  for (let r = 0; r <= state.round; r++) {
    if (r > 0) {
      ni += dirs[r]!
      oi += 1 - dirs[r]!
    }
    const len = commonRunLength(a, b, oi, ni)
    oi += len
    ni += len
    if (len > 0 || r === state.round) {
      runs.push({ oldEnd: oi, newEnd: ni, length: len })
    }
  }
  return runs
}

function getBunDiffForBudget(
  method: 'words' | 'lines',
  oldStr: string,
  newStr: string,
  opts: FastDiffOptions,
): { diff: BunDiffApi; maxEditLength: number } | undefined {
  if (typeof Bun === 'undefined') return undefined
  const api = (Bun as unknown as { diff?: BunDiffApi }).diff
  if (!api || typeof api[method] !== 'function') return undefined
  const shorter = oldStr.length < newStr.length ? oldStr : newStr
  const tokenCount = api[method](shorter, shorter)?.[0]?.count ?? 0
  if (tokenCount > BUN_DIFF_MAX_TOKENS) return undefined
  let maxEditLength = 0
  for (let step = BUN_DIFF_MAX_TOKENS; step >= 1; step /= 2) {
    const candidate = maxEditLength + step
    if (
      tokenCount + candidate <= BUN_DIFF_MAX_TOKENS &&
      fitsWithinBudget(candidate, tokenCount, opts)
    ) {
      maxEditLength = candidate
    }
  }
  return { diff: api, maxEditLength }
}

function buildChanges<T, R>(
  oldSeq: T[],
  newSeq: T[],
  runs: MatchRun[],
  join: (items: T[]) => R,
): Array<{ count: number; added: boolean; removed: boolean; value: R }> {
  const out: Array<{
    count: number
    added: boolean
    removed: boolean
    value: R
  }> = []
  let oi = 0
  let ni = 0
  for (const { oldEnd, newEnd, length } of runs) {
    const oldStart = oldEnd - length
    const newStart = newEnd - length
    if (oldStart > oi) {
      out.push({
        count: oldStart - oi,
        added: false,
        removed: true,
        value: join(oldSeq.slice(oi, oldStart)),
      })
    }
    if (newStart > ni) {
      out.push({
        count: newStart - ni,
        added: true,
        removed: false,
        value: join(newSeq.slice(ni, newStart)),
      })
    }
    if (length > 0) {
      out.push({
        count: length,
        added: false,
        removed: false,
        value: join(newSeq.slice(newStart, newEnd)),
      })
    }
    oi = oldEnd
    ni = newEnd
  }
  return out
}

function commonEdgeLength(
  oldStr: string,
  newStr: string,
  maxLen: number,
  dir: 1 | -1,
): number {
  let matched = 0
  for (let step = 1_073_741_824; step >= PREFIX_MIN_STEP; step /= 2) {
    const next = matched + step
    if (
      next <= maxLen &&
      (dir === 1
        ? oldStr.slice(matched, next) === newStr.slice(matched, next)
        : oldStr.slice(-next, oldStr.length - matched) ===
          newStr.slice(-next, newStr.length - matched))
    ) {
      matched = next
    }
  }
  return matched
}

function splitLinesPreserveNoNewline(str: string): string[] {
  const parts = str.split('\n')
  const last = parts.pop()
  if (last) parts.push(`${last}\n`)
  return parts
}

type PreparedLines = {
  oldLines: string[]
  newLines: string[]
  head: string
  headLines: number
  tail: string
}

function* streamTailLines(prep: PreparedLines): Generator<void, void, unknown> {
  for (let chunk = PREFIX_MIN_STEP; prep.tail; chunk *= 2) {
    const end = prep.tail.indexOf('\n', chunk) + 1 || prep.tail.length
    for (const line of splitLinesPreserveNoNewline(prep.tail.slice(0, end))) {
      prep.oldLines.push(line)
      prep.newLines.push(line)
    }
    prep.tail = prep.tail.slice(end)
    yield
  }
}

function computeLineRuns(
  oldStr: string,
  newStr: string,
  context: number,
  opts: FastDiffOptions,
): [PreparedLines, MatchRun[]] | undefined {
  const minLen = Math.min(oldStr.length, newStr.length)
  const prefixBytes = commonEdgeLength(oldStr, newStr, minLen, 1)
  const suffixBytes = commonEdgeLength(oldStr, newStr, minLen - prefixBytes, -1)
  let headEnd = prefixBytes
  for (let i = 0; i <= context && headEnd > 0; i++) {
    headEnd = headEnd > 1 ? oldStr.lastIndexOf('\n', headEnd - 2) + 1 : 0
  }
  const rawTail = oldStr.slice(oldStr.length - suffixBytes)
  const tail = rawTail.slice(rawTail.indexOf('\n') + 1 || suffixBytes)
  const head = oldStr.slice(0, headEnd)
  const prep: PreparedLines = {
    oldLines: splitLinesPreserveNoNewline(
      oldStr.slice(headEnd, oldStr.length - tail.length),
    ),
    newLines: splitLinesPreserveNoNewline(
      newStr.slice(headEnd, newStr.length - tail.length),
    ),
    head,
    headLines: countChar(head, '\n'),
    tail,
  }
  const tailGen = streamTailLines(prep)
  const runs = myersDiff(prep.oldLines, prep.newLines, opts, {
    steps: tailGen,
    size: tail.length,
  })
  if (!runs) return undefined
  const lastRun = runs[runs.length - 1]
  if (lastRun) {
    while (lastRun.length < context && !tailGen.next().done) {
      lastRun.length += prep.oldLines.length - lastRun.oldEnd
      lastRun.oldEnd = prep.oldLines.length
      lastRun.newEnd = prep.newLines.length
    }
  }
  return [prep, runs]
}

function wordCharKind(str: string, idx: number): 'word' | 'space' | undefined {
  const code = str.charCodeAt(idx)
  const lower = code | 32
  if (
    code < 192
      ? (lower >= 97 && lower <= 122) ||
        (code >= 48 && code <= 57) ||
        code === 95 ||
        code === 173
      : code < 768
        ? lower !== 247 && code !== 711 && (code < 728 || code > 733)
        : code >> 8 === 30
  ) {
    return 'word'
  }
  return code !== 10 && code !== 13 && !str[idx]!.trim() ? 'space' : undefined
}

function tokenizeWordsWithSpace(str: string): string[] {
  const tokens: string[] = []
  for (let start = 0, end = 0; start < str.length; start = end) {
    const kind = wordCharKind(str, end++)
    if (kind) {
      while (end < str.length && wordCharKind(str, end) === kind) end++
    } else if (
      str.startsWith('\r\n', start) ||
      (str.codePointAt(start) ?? 0) > 65535
    ) {
      end++
    }
    tokens.push(str.slice(start, end))
  }
  return tokens
}

function pushHunkLines(
  hunk: StructuredPatchHunk,
  prefix: ' ' | '-' | '+',
  lines: string[],
  start: number,
  end: number,
): void {
  if (start === end) return
  const joined = (prefix + lines.slice(start, end).join(`\n${prefix}`)).split(
    '\n',
  )
  for (const line of joined) {
    hunk.lines.push(line || NO_NEWLINE_MARKER)
  }
}

/** Gold 334 `l8l` (`chunk-fcjxxw9t.js`): fast array diff. */
export function fastDiffArrays<T>(
  oldArr: T[],
  newArr: T[],
): Array<{ count: number; added: boolean; removed: boolean; value: T[] }> {
  const runs = myersDiff(oldArr, newArr, {}) ?? []
  return buildChanges(oldArr, newArr, runs, slice => slice)
}

/** Gold 334 `d8l` (`chunk-fcjxxw9t.js`): fast word-with-space diff. */
export function fastDiffWordsWithSpace(
  oldStr: string,
  newStr: string,
): FastDiffChange[] {
  const bun = getBunDiffForBudget('words', oldStr, newStr, {})
  const bunResult = bun?.diff.words(oldStr, newStr, {
    maxEditLength: bun.maxEditLength,
  })
  if (bunResult) return bunResult
  const oldTokens = tokenizeWordsWithSpace(oldStr)
  const newTokens = tokenizeWordsWithSpace(newStr)
  const runs = myersDiff(oldTokens, newTokens, {}) ?? []
  return buildChanges(oldTokens, newTokens, runs, slice => slice.join(''))
}

/** Gold 334 `b2r` (`chunk-fcjxxw9t.js`): fast line diff with budget/timeout support. */
export function fastDiffLines(
  oldStr: string,
  newStr: string,
  opts: FastDiffOptions = {},
): FastDiffChange[] | undefined {
  const bun = getBunDiffForBudget('lines', oldStr, newStr, opts)
  const bunResult = bun?.diff.lines(oldStr, newStr, {
    maxEditLength: bun.maxEditLength,
  })
  if (bun && (bunResult || bun.maxEditLength === opts.maxEditLength)) {
    return bunResult
  }
  const computed = computeLineRuns(oldStr, newStr, 1, opts)
  if (!computed) return undefined
  const [{ oldLines, newLines, head, headLines, tail }, runs] = computed
  const changes = buildChanges(oldLines, newLines, runs, lines =>
    lines[lines.length - 1]!.endsWith('\n')
      ? lines.join('\n').slice(0, -1)
      : `${lines.join('\n')}\n`,
  )
  if (head && changes.length > 0) {
    changes[0]!.count += headLines
    changes[0]!.value = head + changes[0]!.value
  }
  if (tail && changes.length > 0) {
    const last = changes[changes.length - 1]!
    last.count += countChar(tail.slice(0, -1), '\n') + 1
    last.value += tail
  }
  return changes
}

function trimCommonPrefixSuffixWindow(
  oldStr: string,
  newStr: string,
  context: number,
):
  | {
      oldSlice: string
      newSlice: string
      lineOffset: number
    }
  | undefined {
  // Only trim when inputs are large enough to benefit and context is finite/small
  if (context > 10_000 || (oldStr.length < 16_384 && newStr.length < 16_384)) {
    return undefined
  }
  const minLen = Math.min(oldStr.length, newStr.length)
  let prefixChars = commonEdgeLength(oldStr, newStr, minLen, 1)
  while (
    prefixChars < minLen &&
    oldStr.charCodeAt(prefixChars) === newStr.charCodeAt(prefixChars)
  ) {
    prefixChars++
  }
  if (prefixChars === oldStr.length && prefixChars === newStr.length) {
    return { oldSlice: '', newSlice: '', lineOffset: 0 }
  }
  const maxSuffix = minLen - prefixChars
  let suffixChars = commonEdgeLength(oldStr, newStr, maxSuffix, -1)
  while (
    suffixChars < maxSuffix &&
    oldStr.charCodeAt(oldStr.length - 1 - suffixChars) ===
      newStr.charCodeAt(newStr.length - 1 - suffixChars)
  ) {
    suffixChars++
  }
  let sliceStart =
    prefixChars > 0 ? oldStr.lastIndexOf('\n', prefixChars - 1) + 1 : 0
  for (let i = 0; i < context && sliceStart > 0; i++) {
    sliceStart =
      sliceStart > 1 ? oldStr.lastIndexOf('\n', sliceStart - 2) + 1 : 0
  }
  let oldSliceEnd = oldStr.length - suffixChars
  const nl = oldStr.indexOf('\n', oldSliceEnd)
  if (nl === -1) {
    oldSliceEnd = oldStr.length
  } else {
    oldSliceEnd = nl + 1
    for (let i = 0; i < context && oldSliceEnd < oldStr.length; i++) {
      const nextNl = oldStr.indexOf('\n', oldSliceEnd)
      if (nextNl === -1) {
        oldSliceEnd = oldStr.length
        break
      }
      oldSliceEnd = nextNl + 1
    }
  }
  const keptTail = oldStr.length - oldSliceEnd
  if (sliceStart === 0 && keptTail === 0) {
    return undefined
  }
  const newSliceEnd = Math.max(sliceStart, newStr.length - keptTail)
  const oldSlice = oldStr.slice(sliceStart, Math.max(sliceStart, oldSliceEnd))
  const newSlice = newStr.slice(sliceStart, Math.max(sliceStart, newSliceEnd))
  if (oldSlice.length >= oldStr.length && newSlice.length >= newStr.length) {
    return undefined
  }
  const lineOffset =
    sliceStart > 0 ? countChar(oldStr.slice(0, sliceStart), '\n') : 0
  return {
    oldSlice,
    newSlice,
    lineOffset,
  }
}

/** Gold 334 `Dge` (`chunk-fcjxxw9t.js`) + 2.1.340 (#162): fast structured patch with budget/timeout support. */
export function fastStructuredPatch(
  oldFileName: string,
  newFileName: string,
  oldStr: string,
  newStr: string,
  oldHeader: string | undefined,
  newHeader: string | undefined,
  opts: FastStructuredPatchOptions,
):
  | {
      oldFileName: string
      newFileName: string
      oldHeader?: string
      newHeader?: string
      hunks: StructuredPatchHunk[]
    }
  | undefined {
  const { context } = opts
  // Official 2.1.340 (#162): trim identical prefix/suffix lines before invoking
  // Bun diff or Myers search so small edits in very large files stay O(changed).
  const trimmed = trimCommonPrefixSuffixWindow(oldStr, newStr, context)
  if (trimmed) {
    if (trimmed.oldSlice === '' && trimmed.newSlice === '') {
      return { oldFileName, newFileName, oldHeader, newHeader, hunks: [] }
    }
    const sub = fastStructuredPatch(
      oldFileName,
      newFileName,
      trimmed.oldSlice,
      trimmed.newSlice,
      oldHeader,
      newHeader,
      opts,
    )
    if (!sub) return undefined
    return {
      ...sub,
      hunks: adjustHunkLineNumbers(sub.hunks, trimmed.lineOffset),
    }
  }
  const bun = getBunDiffForBudget('lines', oldStr, newStr, opts)
  const bunHunks = bun?.diff.hunks(oldStr, newStr, {
    maxEditLength: bun.maxEditLength,
    context,
  })
  if (bun && (bunHunks || bun.maxEditLength === opts.maxEditLength)) {
    return bunHunks
      ? { oldFileName, newFileName, oldHeader, newHeader, hunks: bunHunks }
      : undefined
  }
  const computed = computeLineRuns(oldStr, newStr, context, opts)
  if (!computed) return undefined
  const [{ oldLines, newLines, headLines }, runs] = computed
  const baseLine = headLines + 1
  const hunks: StructuredPatchHunk[] = []
  let current: StructuredPatchHunk | undefined
  let oi = 0
  let ni = 0
  const lastRun = runs[runs.length - 1]
  for (const run of runs) {
    const oldStart = run.oldEnd - run.length
    const newStart = run.newEnd - run.length
    if (oldStart > oi || newStart > ni) {
      if (!current) {
        const leading = Math.min(context, oi)
        current = {
          oldStart: baseLine + oi - leading,
          oldLines: leading,
          newStart: baseLine + ni - leading,
          newLines: leading,
          lines: [],
        }
        hunks.push(current)
        pushHunkLines(current, ' ', newLines, ni - leading, ni)
      }
      pushHunkLines(current, '-', oldLines, oi, oldStart)
      pushHunkLines(current, '+', newLines, ni, newStart)
      const bridge = run.length <= 2 * context && run !== lastRun
      const trailing = bridge ? run.length : Math.min(context, run.length)
      pushHunkLines(current, ' ', newLines, newStart, newStart + trailing)
      current.oldLines += oldStart - oi + trailing
      current.newLines += newStart - ni + trailing
      if (!bridge) current = undefined
    }
    oi = run.oldEnd
    ni = run.newEnd
  }
  return { oldFileName, newFileName, oldHeader, newHeader, hunks }
}

/**
 * Shifts hunk line numbers by offset. Use when getPatchForDisplay received
 * a slice of the file (e.g. readEditContext) rather than the whole file —
 * callers pass `ctx.lineOffset - 1` to convert slice-relative to file-relative.
 */
export function adjustHunkLineNumbers(
  hunks: StructuredPatchHunk[],
  offset: number,
): StructuredPatchHunk[] {
  if (offset === 0) return hunks
  return hunks.map(h => ({
    ...h,
    oldStart: h.oldStart + offset,
    newStart: h.newStart + offset,
  }))
}

// Legacy escaping for jsdiff fallback when ignoreWhitespace=true.
const AMPERSAND_TOKEN = '<<:AMPERSAND_TOKEN:>>'
const DOLLAR_TOKEN = '<<:DOLLAR_TOKEN:>>'

function escapeForDiff(s: string): string {
  return s.replaceAll('&', AMPERSAND_TOKEN).replaceAll('$', DOLLAR_TOKEN)
}

function unescapeFromDiff(s: string): string {
  return s.replaceAll(AMPERSAND_TOKEN, '&').replaceAll(DOLLAR_TOKEN, '$')
}

function convertHunkLeadingTabs(
  hunks: StructuredPatchHunk[],
): StructuredPatchHunk[] {
  return hunks.map(hunk => ({
    ...hunk,
    lines: hunk.lines.map(
      line => line.slice(0, 1) + convertLeadingTabsToSpaces(line.slice(1)),
    ),
  }))
}

/**
 * Count lines added and removed in a patch and update the total.
 * For new files, pass the content string as the second parameter.
 * densable `wme`: when patch is empty and old+new are supplied (Write omit-large
 * update), count lines from the full strings instead of hunks.
 * @param patch Array of diff hunks
 * @param newFileContent Optional content string for new files / omit-large Write
 * @param oldFileContent Optional prior content for omit-large Write updates
 */
export function countLinesChanged(
  patch: StructuredPatchHunk[],
  newFileContent?: string,
  oldFileContent?: string,
): void {
  let numAdditions = 0
  let numRemovals = 0

  if (patch.length === 0 && (newFileContent || oldFileContent)) {
    // densable wme: empty hunks + full strings (create, or Write TB omit gate)
    if (newFileContent) {
      numAdditions = newFileContent.split(/\r?\n/).length
    }
    if (oldFileContent) {
      numRemovals = oldFileContent.split(/\r?\n/).length
    }
  } else {
    numAdditions = patch.reduce(
      (acc, hunk) => acc + count(hunk.lines, _ => _.startsWith('+')),
      0,
    )
    numRemovals = patch.reduce(
      (acc, hunk) => acc + count(hunk.lines, _ => _.startsWith('-')),
      0,
    )
  }

  addToTotalLinesChanged(numAdditions, numRemovals)

  getLocCounter()?.add(numAdditions, { type: 'added' })
  getLocCounter()?.add(numRemovals, { type: 'removed' })

  logEvent('tengu_file_changed', {
    lines_added: numAdditions,
    lines_removed: numRemovals,
  })
}

export function getPatchFromContents({
  filePath,
  oldContent,
  newContent,
  ignoreWhitespace = false,
  singleHunk = false,
  convertTabs = false,
  isForToolResult = false,
}: {
  filePath: string
  oldContent: string
  newContent: string
  ignoreWhitespace?: boolean
  singleHunk?: boolean
  convertTabs?: boolean
  isForToolResult?: boolean
}): StructuredPatchHunk[] {
  const context = singleHunk ? 100_000 : CONTEXT_LINES
  if (ignoreWhitespace) {
    const result = diffStructuredPatch(
      filePath,
      filePath,
      escapeForDiff(oldContent),
      escapeForDiff(newContent),
      undefined,
      undefined,
      {
        ignoreWhitespace,
        context,
        timeout: DIFF_TIMEOUT_MS,
      },
    )
    if (!result) {
      return []
    }
    const unescaped = result.hunks.map(_ => ({
      ..._,
      lines: _.lines.map(unescapeFromDiff),
    }))
    return convertTabs ? convertHunkLeadingTabs(unescaped) : unescaped
  }
  const hunks = isForToolResult
    ? fastStructuredPatch('', '', oldContent, newContent, '', '', {
        context,
        timeout: DIFF_TIMEOUT_MS,
        maxSearchSteps: TOOL_RESULT_MAX_SEARCH_STEPS,
        skipsSearchOfUnshared: true,
      })?.hunks
    : fastStructuredPatch(
        filePath,
        filePath,
        oldContent,
        newContent,
        undefined,
        undefined,
        {
          context,
          timeout: DIFF_TIMEOUT_MS,
        },
      )?.hunks
  if (!hunks) {
    return []
  }
  return convertTabs ? convertHunkLeadingTabs(hunks) : hunks
}

/**
 * Get a patch for display with edits applied
 * @param filePath The path to the file
 * @param fileContents The contents of the file
 * @param edits An array of edits to apply to the file
 * @param ignoreWhitespace Whether to ignore whitespace changes
 * @returns An array of hunks representing the diff
 *
 * NOTE: This function will return the diff with all leading tabs
 * rendered as spaces for display
 */

export function getPatchForDisplay({
  filePath,
  fileContents,
  edits,
  ignoreWhitespace = false,
}: {
  filePath: string
  fileContents: string
  edits: FileEdit[]
  ignoreWhitespace?: boolean
}): StructuredPatchHunk[] {
  if (ignoreWhitespace) {
    const preparedFileContents = escapeForDiff(
      convertLeadingTabsToSpaces(fileContents),
    )
    const result = diffStructuredPatch(
      filePath,
      filePath,
      preparedFileContents,
      edits.reduce((p, edit) => {
        const { old_string, new_string } = edit
        const replace_all = 'replace_all' in edit ? edit.replace_all : false
        const escapedOldString = escapeForDiff(
          convertLeadingTabsToSpaces(old_string),
        )
        const escapedNewString = escapeForDiff(
          convertLeadingTabsToSpaces(new_string),
        )

        if (replace_all) {
          return p.replaceAll(escapedOldString, () => escapedNewString)
        } else {
          return p.replace(escapedOldString, () => escapedNewString)
        }
      }, preparedFileContents),
      undefined,
      undefined,
      {
        context: CONTEXT_LINES,
        ignoreWhitespace,
        timeout: DIFF_TIMEOUT_MS,
      },
    )
    if (!result) {
      return []
    }
    return result.hunks.map(_ => ({
      ..._,
      lines: _.lines.map(unescapeFromDiff),
    }))
  }

  const updatedContents = edits.reduce((p, edit) => {
    const { old_string, new_string } = edit
    const replace_all = 'replace_all' in edit ? edit.replace_all : false
    if (replace_all) {
      return p.replaceAll(old_string, () => new_string)
    }
    return p.replace(old_string, () => new_string)
  }, fileContents)
  const result = fastStructuredPatch(
    filePath,
    filePath,
    fileContents,
    updatedContents,
    undefined,
    undefined,
    {
      context: CONTEXT_LINES,
      timeout: DIFF_TIMEOUT_MS,
    },
  )
  if (!result) {
    return []
  }
  return convertHunkLeadingTabs(result.hunks)
}

export type { ChangeObject }

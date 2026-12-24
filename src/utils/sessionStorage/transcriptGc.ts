import { isDisklessActive, logDisklessWriteSkipped } from '../disklessGuards.js'
import { jsonParse } from '../slowOperations.js'
import { renameSync, statSync } from 'fs'
import { open as fsOpen, stat, unlink } from 'fs/promises'
import { StringDecoder } from 'string_decoder'
import type { GcRowDisposition } from './types.js'
import { shouldSkipLowYieldCompact } from './sessionState.js'
import { fsyncDirBestEffort, writeExactToHandle } from './fsHelpers.js'

const GC_ROW_DISPOSITION: Record<string, GcRowDisposition> = {
  user: 'transcript',
  assistant: 'transcript',
  system: 'transcript',
  attachment: 'transcript',
  progress: 'boundary-cleared',
  'file-history-snapshot': 'boundary-cleared',
  'file-history-delta': 'boundary-cleared',
  'last-prompt': 'boundary-cleared',
  'continued-in': 'boundary-cleared',
  'resume-head-vouch': 'boundary-cleared',
  'api-request-shape': 'boundary-cleared',
  'api-request-blob': 'boundary-cleared',
  'api-request': 'boundary-cleared',
  'api-request-resumed': 'boundary-cleared',
  'content-replacement': 'accumulate',
  'data-flow-records': 'accumulate',
  'data-flow-incomplete': 'accumulate',
  'fork-context-ref': 'accumulate',
  'frame-link': 'accumulate',
  'artifact-comment-monitor': 'accumulate',
  'memory-mode': 'accumulate',
  'derived-from': 'last-wins',
  summary: 'last-wins',
  'custom-title': 'last-wins',
  'ended-by-model': 'last-wins',
  'ai-title': 'last-wins',
  tag: 'last-wins',
  relocated: 'last-wins',
  'agent-name': 'last-wins',
  'agent-color': 'last-wins',
  'agent-setting': 'last-wins',
  'pr-link': 'last-wins',
  'artifact-autoreact-ledger': 'last-wins',
  'bridge-session': 'last-wins',
  'history-suppression': 'last-wins',
  'attribution-snapshot': 'last-wins',
  mode: 'last-wins',
  'permission-mode': 'last-wins',
  'repl-mode': 'last-wins',
  'session-model': 'last-wins',
  'isolation-latch': 'last-wins',
  'session-owner': 'last-wins',
  'dev-mods': 'last-wins',
  'atis-latch': 'last-wins',
  'tools-used': 'last-wins',
  'worktree-state': 'last-wins',
  'cost-state': 'last-wins',
  'queue-operation': 'last-wins',
  'observer-ref': 'last-wins',
}

/**
 * Official 2.1.328 `BZe`: large `last-wins` rows whose earlier occurrences are
 * dropped even on the same side of the latest `compact_boundary`.
 */
const GC_DROP_SUPERSEDED_LAST_WINS = new Set([
  'attribution-snapshot',
  'artifact-autoreact-ledger',
  'tools-used',
])

/**
 * Official 2.1.352 (#289): per-tool-call metadata entries whose pre-compaction
 * rows become obsolete once a non-preserved `compact_boundary` discards the
 * messages that referenced those tool calls. Dropping them prevents O(K*N)
 * gigabyte transcript bloat across repeated compactions while preserving them
 * across partial compactions (`preservedMessages` / `preservedSegment`).
 */
const GC_DROP_BEFORE_NON_PRESERVED_BOUNDARY = new Set([
  'content-replacement',
  'data-flow-records',
  'data-flow-incomplete',
])

function getGcRowDisposition(type: string): GcRowDisposition {
  return GC_ROW_DISPOSITION[type] ?? 'accumulate'
}

/**
 * Official 2.1.328 (`chunk@294254613.js @401746`, `WZe` / `Htn` / `ztn`):
 * compute the set of line indices to retain during local transcript GC.
 *
 * Drops:
 *   - `tombstone` rows
 *   - pre-compact `transcript` and `boundary-cleared` rows before the latest
 *     `compact_boundary` (except `preservedMessages`, `preservedSegment`, and
 *     direct pre-boundary parents of post-boundary messages)
 *   - superseded `last-wins` rows before the boundary, `attribution-snapshot`
 *     rows at/before the latest non-preserved boundary, and superseded `BZe`
 *     (`attribution-snapshot`, `artifact-autoreact-ledger`) rows everywhere
 * while preserving `accumulate` metadata rows, the latest `last-wins` metadata
 * rows, post-boundary rows, and unparseable lines.
 */
type CompactMetaShape = {
  preservedMessages?: { uuids?: string[] }
  preservedSegment?: { headUuid?: string; tailUuid?: string }
}

/**
 * Streaming line-by-line analyzer backing both `buildTranscriptGcKeepLineSet`
 * (in-memory string array) and Pass 1 of `compactTranscriptFileAtomic` (multi-GB
 * streaming without retaining raw line strings in RAM).
 */
function createTranscriptGcKeepAnalyzer(): {
  feedLine: (raw: string, i: number) => void
  finalize: (totalLines: number) => Set<number>
} {
  let lastBoundaryIdx = -1
  let lastNonPreservedBoundaryIdx = -1
  let lastCompactMeta: CompactMetaShape | undefined

  const transcriptByUuid = new Map<
    string,
    { parent?: string | null; idx: number }
  >()
  const snapshotByMsgId = new Map<string, number>()
  const deltasByMsgId = new Map<string, number[]>()
  const keepIdx = new Set<number>()
  const boundaryDropIfNonPreserved: number[] = []
  const lastMeta = new Map<string, { idx: number; type: string }>()
  const supersededLastWins = new Set<number>()
  const tombstoneIdx = new Set<number>()
  const emptyIdx = new Set<number>()

  const feedLine = (raw: string, i: number): void => {
    if (!raw) {
      emptyIdx.add(i)
      return
    }
    let start = 0
    while (start < raw.length && raw.charCodeAt(start) === 0) start++
    const line = start > 0 ? raw.slice(start) : raw
    let obj: Record<string, unknown> | null = null
    try {
      const parsed = jsonParse(line)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>
      }
    } catch {
      obj = null
    }
    if (!obj) {
      keepIdx.add(i)
      return
    }
    const type = typeof obj.type === 'string' ? obj.type : ''
    if (!type) {
      keepIdx.add(i)
      return
    }
    if (type === 'tombstone') {
      tombstoneIdx.add(i)
      return
    }
    if (type === 'file-history-snapshot' && typeof obj.messageId === 'string') {
      snapshotByMsgId.set(obj.messageId, i)
    } else if (
      type === 'file-history-delta' &&
      typeof obj.messageId === 'string'
    ) {
      const arr = deltasByMsgId.get(obj.messageId)
      if (arr) arr.push(i)
      else deltasByMsgId.set(obj.messageId, [i])
    }

    const disposition = getGcRowDisposition(type)
    if (disposition === 'transcript') {
      if (typeof obj.uuid === 'string') {
        const parent =
          typeof obj.parentUuid === 'string'
            ? obj.parentUuid
            : obj.parentUuid === null
              ? null
              : undefined
        transcriptByUuid.set(obj.uuid, { parent, idx: i })
      }
      if (type === 'system' && obj.subtype === 'compact_boundary') {
        lastBoundaryIdx = i
        const meta =
          obj.compactMetadata &&
          typeof obj.compactMetadata === 'object' &&
          !Array.isArray(obj.compactMetadata)
            ? (obj.compactMetadata as CompactMetaShape)
            : undefined
        lastCompactMeta = meta
        if (!meta?.preservedSegment && !meta?.preservedMessages) {
          lastNonPreservedBoundaryIdx = i
        }
      }
    } else if (disposition === 'accumulate') {
      if (GC_DROP_BEFORE_NON_PRESERVED_BOUNDARY.has(type)) {
        boundaryDropIfNonPreserved.push(i)
      } else {
        keepIdx.add(i)
      }
    } else if (disposition === 'last-wins') {
      const scopeId =
        type === 'summary'
          ? typeof obj.leafUuid === 'string'
            ? obj.leafUuid
            : ''
          : typeof obj.sessionId === 'string'
            ? obj.sessionId
            : ''
      const key = `${type}:${scopeId}`
      const prev = lastMeta.get(key)
      if (prev && GC_DROP_SUPERSEDED_LAST_WINS.has(type)) {
        supersededLastWins.add(prev.idx)
      }
      lastMeta.set(key, { idx: i, type })
    }
  }

  const finalize = (totalLines: number): Set<number> => {
    const buildFallbackAllNonTombstone = (): Set<number> => {
      const fallback = new Set<number>()
      for (let i = 0; i < totalLines; i++) {
        if (emptyIdx.has(i)) continue
        if (tombstoneIdx.has(i) || supersededLastWins.has(i)) continue
        fallback.add(i)
      }
      return fallback
    }

    if (lastBoundaryIdx < 0) {
      return buildFallbackAllNonTombstone()
    }

    // Preserve compactMetadata.preservedMessages or compactMetadata.preservedSegment
    if (Array.isArray(lastCompactMeta?.preservedMessages?.uuids)) {
      for (const uuid of lastCompactMeta.preservedMessages.uuids) {
        const rec = transcriptByUuid.get(uuid)
        if (!rec) {
          return buildFallbackAllNonTombstone()
        }
        keepIdx.add(rec.idx)
        const snapIdx = snapshotByMsgId.get(uuid)
        if (snapIdx !== undefined) keepIdx.add(snapIdx)
        const deltaIdxs = deltasByMsgId.get(uuid)
        if (deltaIdxs) {
          for (const d of deltaIdxs) keepIdx.add(d)
        }
      }
    } else if (
      lastCompactMeta?.preservedSegment?.headUuid &&
      lastCompactMeta?.preservedSegment?.tailUuid
    ) {
      const { headUuid, tailUuid } = lastCompactMeta.preservedSegment
      let cur: string | null | undefined = tailUuid
      const seen = new Set<string>()
      while (cur && !seen.has(cur)) {
        seen.add(cur)
        const rec = transcriptByUuid.get(cur)
        if (rec) {
          keepIdx.add(rec.idx)
          const snapIdx = snapshotByMsgId.get(cur)
          if (snapIdx !== undefined) keepIdx.add(snapIdx)
          const deltaIdxs = deltasByMsgId.get(cur)
          if (deltaIdxs) {
            for (const d of deltaIdxs) keepIdx.add(d)
          }
          if (cur === headUuid) break
        }
        cur = rec?.parent
      }
      if (cur !== headUuid) {
        return buildFallbackAllNonTombstone()
      }
    }

    // Preserve direct pre-boundary parents of post-boundary transcript messages
    for (const { parent, idx } of transcriptByUuid.values()) {
      if (!parent || idx < lastBoundaryIdx) continue
      const parentRec = transcriptByUuid.get(parent)
      if (parentRec && parentRec.idx < lastBoundaryIdx) {
        keepIdx.add(parentRec.idx)
      }
    }

    // Official 2.1.352 (#289): keep per-tool-call accumulate rows only when
    // they postdate the latest non-preserved compact_boundary (or when no
    // non-preserved compact_boundary exists, e.g. partial compact with
    // preservedMessages / preservedSegment).
    for (const idx of boundaryDropIfNonPreserved) {
      if (
        lastNonPreservedBoundaryIdx < 0 ||
        idx > lastNonPreservedBoundaryIdx
      ) {
        keepIdx.add(idx)
      }
    }

    // Retain the latest pre-boundary `last-wins` metadata rows (`ztn`), dropping
    // `attribution-snapshot` rows at or before the latest non-preserved boundary.
    for (const { idx, type } of lastMeta.values()) {
      if (
        idx < lastBoundaryIdx &&
        (type !== 'attribution-snapshot' || idx > lastNonPreservedBoundaryIdx)
      ) {
        keepIdx.add(idx)
      }
    }

    const result = new Set<number>()
    for (let i = 0; i < totalLines; i++) {
      if (emptyIdx.has(i)) continue
      if (tombstoneIdx.has(i) || supersededLastWins.has(i)) continue
      if (i >= lastBoundaryIdx || keepIdx.has(i)) {
        result.add(i)
      }
    }
    return result
  }

  return { feedLine, finalize }
}

export function buildTranscriptGcKeepLineSet(
  lines: readonly string[],
): Set<number> {
  const analyzer = createTranscriptGcKeepAnalyzer()
  for (let i = 0; i < lines.length; i++) {
    analyzer.feedLine(lines[i] ?? '', i)
  }
  return analyzer.finalize(lines.length)
}

export function defaultTranscriptGcKeepLine(line: string): boolean {
  if (!line) return false
  try {
    const parsed = jsonParse(line) as { type?: unknown } | null
    if (parsed && typeof parsed === 'object' && parsed.type === 'tombstone') {
      return false
    }
  } catch {
    // Preserve unparseable lines rather than silently dropping data
  }
  return true
}

/**
 * Official #530 — split JSONL transcript strictly on `\n` (and strip trailing
 * `\r`), NEVER on Unicode line/paragraph separators U+2028 / U+2029, so
 * messages containing U+2028 or U+2029 are preserved intact during local GC.
 */
export function splitTranscriptJsonlLines(content: string): string[] {
  const lines: string[] = []
  let start = 0
  for (let i = 0; i <= content.length; i++) {
    if (i === content.length || content.charCodeAt(i) === 10) {
      let line = content.slice(start, i)
      if (line.endsWith('\r')) {
        line = line.slice(0, -1)
      }
      if (line.length > 0) {
        lines.push(line)
      }
      start = i + 1
    }
  }
  return lines
}

/**
 * Compact a transcript JSONL string by keeping only reachable/non-superseded
 * lines while preserving U+2028 / U+2029 and skipping low-yield rewrites (<10%).
 */
export function compactTranscriptJsonl(
  content: string,
  shouldKeepLine: (
    line: string,
    index: number,
  ) => boolean = defaultTranscriptGcKeepLine,
): {
  compacted: string
  skippedLowYield: boolean
  bytesBefore: number
  reclaimableBytes: number
} {
  const bytesBefore = Buffer.byteLength(content, 'utf8')
  const lines = splitTranscriptJsonlLines(content)
  const effectiveKeep: (line: string, index: number) => boolean =
    shouldKeepLine === defaultTranscriptGcKeepLine
      ? (() => {
          const keepSet = buildTranscriptGcKeepLineSet(lines)
          return (_line: string, index: number) => keepSet.has(index)
        })()
      : shouldKeepLine
  const kept: string[] = []
  let keptBytes = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (effectiveKeep(line, i)) {
      kept.push(line)
      keptBytes += Buffer.byteLength(line, 'utf8') + 1
    }
  }
  const reclaimableBytes = Math.max(0, bytesBefore - keptBytes)
  if (reclaimableBytes === 0) {
    return {
      compacted: content,
      skippedLowYield: false,
      bytesBefore,
      reclaimableBytes: 0,
    }
  }
  if (shouldSkipLowYieldCompact(bytesBefore, reclaimableBytes)) {
    return {
      compacted: content,
      skippedLowYield: true,
      bytesBefore,
      reclaimableBytes,
    }
  }
  const compacted = kept.length > 0 ? `${kept.join('\n')}\n` : ''
  return {
    compacted,
    skippedLowYield: false,
    bytesBefore,
    reclaimableBytes,
  }
}

/**
 * Read 3 sample slices (start, middle, end — up to 4KB each) from `filePath`
 * at `size` so `compactTranscriptFileAtomic` can detect concurrent in-place
 * rewrites even when `ino`, `size`, and `mtimeMs` happen to match (#2104).
 */
async function readCompactSamples(
  filePath: string,
  size: number,
): Promise<Buffer[]> {
  const sampleBytes = 4096
  const ranges: Array<[number, number]> = [
    [0, Math.min(sampleBytes, size)],
    [
      Math.max(0, Math.floor(size / 2) - Math.floor(sampleBytes / 2)),
      Math.min(sampleBytes, size),
    ],
    [Math.max(0, size - sampleBytes), Math.min(sampleBytes, size)],
  ]
  const fh = await fsOpen(filePath, 'r')
  try {
    const out: Buffer[] = []
    for (const [offset, len] of ranges) {
      const buf = Buffer.alloc(len)
      let read = 0
      while (read < len) {
        const { bytesRead } = await fh.read(
          buf,
          read,
          len - read,
          offset + read,
        )
        if (bytesRead <= 0) break
        read += bytesRead
      }
      out.push(buf.subarray(0, read))
    }
    return out
  } finally {
    await fh.close().catch(() => {})
  }
}

const GC_STREAM_CHUNK_BYTES = 256 * 1024

/**
 * Stream non-empty JSONL lines from `[0, maxBytes)` of `filePath`, splitting
 * strictly on `\n` (stripping trailing `\r`) and preserving U+2028 / U+2029.
 */
async function streamTranscriptJsonlFileLines(
  filePath: string,
  maxBytes: number,
  onLine: (line: string, index: number) => void | Promise<void>,
): Promise<void> {
  const fh = await fsOpen(filePath, 'r')
  const readBuf = Buffer.allocUnsafe(GC_STREAM_CHUNK_BYTES)
  const decoder = new StringDecoder('utf8')
  let carry = ''
  let lineIndex = 0
  let pos = 0

  const emitText = async (text: string): Promise<void> => {
    let start = 0
    for (;;) {
      const nl = text.indexOf('\n', start)
      if (nl === -1) {
        carry += text.slice(start)
        break
      }
      const seg = text.slice(start, nl)
      start = nl + 1
      let line = carry ? carry + seg : seg
      carry = ''
      if (line.endsWith('\r')) {
        line = line.slice(0, -1)
      }
      if (line.length > 0) {
        await onLine(line, lineIndex++)
      }
    }
  }

  try {
    while (pos < maxBytes) {
      const toRead = Math.min(GC_STREAM_CHUNK_BYTES, maxBytes - pos)
      const { bytesRead } = await fh.read(readBuf, 0, toRead, pos)
      if (bytesRead <= 0) break
      pos += bytesRead
      await emitText(decoder.write(readBuf.subarray(0, bytesRead)))
    }
    const trailing = decoder.end()
    if (trailing) {
      await emitText(trailing)
    }
    if (carry.length > 0) {
      let line = carry
      if (line.endsWith('\r')) {
        line = line.slice(0, -1)
      }
      if (line.length > 0) {
        await onLine(line, lineIndex++)
      }
    }
  } finally {
    await fh.close().catch(() => {})
  }
}

/**
 * 2.1.304 #968 + 2.1.323 #2104 (SEA performCompactTranscript): Atomically
 * compact a transcript JSONL file via streaming reads + temp file + sync +
 * rename, guarding against OOM on multi-GB transcripts and concurrent writes
 * with `ino` + `size` + `mtimeMs` + 3-slice content sample verification and a
 * final synchronous stat+rename check immediately before replacing the file.
 */
export async function compactTranscriptFileAtomic(
  filePath: string,
  shouldKeepLine: (line: string, index: number) => boolean,
): Promise<{
  compacted: boolean
  skippedLowYield: boolean
  bytesBefore: number
  bytesAfter: number
  abortedReason?: 'snapshot_mid_line' | 'source_changed'
}> {
  if (isDisklessActive()) {
    logDisklessWriteSkipped(
      'sessionStorage:compactTranscriptFileAtomic',
      filePath,
    )
    return {
      compacted: false,
      skippedLowYield: false,
      bytesBefore: 0,
      bytesAfter: 0,
    }
  }
  const beforeStat = await stat(filePath)
  const beforeSamples = await readCompactSamples(filePath, beforeStat.size)
  const tailSample = beforeSamples[2]
  if (!tailSample || tailSample.length === 0 || tailSample.at(-1) !== 0x0a) {
    return {
      compacted: false,
      skippedLowYield: false,
      bytesBefore: beforeStat.size,
      bytesAfter: beforeStat.size,
      abortedReason: 'snapshot_mid_line',
    }
  }

  const bytesBefore = beforeStat.size
  let defaultKeepSet: Set<number> | undefined
  if (shouldKeepLine === defaultTranscriptGcKeepLine) {
    // Pass 1 (streaming): build keep-line indices without retaining raw line strings.
    const analyzer = createTranscriptGcKeepAnalyzer()
    const lineByteLengths: number[] = []
    await streamTranscriptJsonlFileLines(filePath, bytesBefore, (line, idx) => {
      analyzer.feedLine(line, idx)
      lineByteLengths.push(Buffer.byteLength(line, 'utf8') + 1)
    })
    defaultKeepSet = analyzer.finalize(lineByteLengths.length)
    let keptBytes = 0
    for (const idx of defaultKeepSet) {
      keptBytes += lineByteLengths[idx] ?? 0
    }
    const reclaimableBytes = Math.max(0, bytesBefore - keptBytes)
    if (reclaimableBytes === 0) {
      return {
        compacted: false,
        skippedLowYield: false,
        bytesBefore,
        bytesAfter: bytesBefore,
      }
    }
    if (shouldSkipLowYieldCompact(bytesBefore, reclaimableBytes)) {
      return {
        compacted: false,
        skippedLowYield: true,
        bytesBefore,
        bytesAfter: bytesBefore,
      }
    }
  }

  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
  let handle: Awaited<ReturnType<typeof fsOpen>> | undefined
  let renamed = false
  try {
    handle = await fsOpen(tmpPath, 'wx', 0o600)
    let outBuf = ''
    let bytesWrittenTotal = 0
    const flushOut = async (): Promise<void> => {
      if (outBuf.length === 0) return
      const payload = Buffer.from(outBuf, 'utf8')
      outBuf = ''
      await writeExactToHandle(handle!, payload, null)
      bytesWrittenTotal += payload.byteLength
    }

    await streamTranscriptJsonlFileLines(
      filePath,
      bytesBefore,
      async (line, idx) => {
        const keep =
          defaultKeepSet !== undefined
            ? defaultKeepSet.has(idx)
            : shouldKeepLine(line, idx)
        if (!keep) return
        outBuf += `${line}\n`
        if (outBuf.length >= GC_STREAM_CHUNK_BYTES) {
          await flushOut()
        }
      },
    )
    await flushOut()

    if (defaultKeepSet === undefined) {
      const reclaimableBytes = Math.max(0, bytesBefore - bytesWrittenTotal)
      if (reclaimableBytes === 0) {
        return {
          compacted: false,
          skippedLowYield: false,
          bytesBefore,
          bytesAfter: bytesBefore,
        }
      }
      if (shouldSkipLowYieldCompact(bytesBefore, reclaimableBytes)) {
        return {
          compacted: false,
          skippedLowYield: true,
          bytesBefore,
          bytesAfter: bytesBefore,
        }
      }
    }

    try {
      await handle.sync()
    } catch {
      // Best-effort on filesystems without fsync
    }
    await handle.close()
    handle = undefined

    const currentStat = await stat(filePath)
    // Official 2.1.323 #2104: check inode (`ino`), size, mtimeMs, AND 3-slice
    // byte samples so concurrent replacement or in-place rewrite by another
    // process never loses messages.
    if (
      currentStat.ino !== beforeStat.ino ||
      currentStat.size !== beforeStat.size ||
      currentStat.mtimeMs !== beforeStat.mtimeMs
    ) {
      return {
        compacted: false,
        skippedLowYield: false,
        bytesBefore,
        bytesAfter: currentStat.size,
        abortedReason: 'source_changed',
      }
    }
    const afterSamples = await readCompactSamples(filePath, beforeStat.size)
    const sampleChanged = beforeSamples.some(
      (buf, idx) => !afterSamples[idx] || !buf.equals(afterSamples[idx]!),
    )
    if (sampleChanged) {
      return {
        compacted: false,
        skippedLowYield: false,
        bytesBefore,
        bytesAfter: currentStat.size,
        abortedReason: 'source_changed',
      }
    }
    // Final synchronous stat + rename in the same JS tick prevents any
    // in-process synchronous appendEntryToFile (saveCustomTitle/saveTag/etc.)
    // from interleaving between sample verification and rename.
    const finalStat = statSync(filePath)
    if (
      finalStat.ino !== beforeStat.ino ||
      finalStat.size !== beforeStat.size ||
      finalStat.mtimeMs !== beforeStat.mtimeMs
    ) {
      return {
        compacted: false,
        skippedLowYield: false,
        bytesBefore,
        bytesAfter: finalStat.size,
        abortedReason: 'source_changed',
      }
    }
    renameSync(tmpPath, filePath)
    renamed = true
    await fsyncDirBestEffort(filePath)
    return {
      compacted: true,
      skippedLowYield: false,
      bytesBefore,
      bytesAfter: bytesWrittenTotal,
    }
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {})
    }
    if (!renamed) {
      await unlink(tmpPath).catch(() => {})
    }
  }
}

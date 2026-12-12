/**
 * Framed-stream scanning, range/whole value reads, and digest stream head stats
 * extracted from `digestLog.ts` (strictly one-way dependency on `./digestLog.js`).
 */

import { constants as fsConstants } from 'fs'
import {
  type FileHandle,
  lstat,
  open,
  readFile,
  readlink,
  realpath,
  stat,
} from 'fs/promises'
import { basename, dirname, join } from 'path'
import { getErrnoCode, isENOENT } from '../errors.js'
import { openRegularFile } from './atomicWrite.js'
import type { StorageV5Result } from './createLocalFsBackend.js'
import {
  type DigestHost,
  type DigestIndexEntry,
  type DigestLogIdentity,
  ensureDirectoryTreeForPath,
  err,
  hashContentVersion,
  isFramedDigestStreamKey,
  isSameDigestLogIdentity,
  loadDigestIndex,
  ok,
  type PathEnsureKind,
  resolveDigestStreamLayout,
  type ScanCountCacheEntry,
  toDigestLogIdentity,
} from './digestLog.js'
import { validateStorageKey } from './writeValidate.js'

export type FramedStreamStamp = {
  generation: string | number
  size: number
  mtimeMs: number
}

export type FramedStreamEntry = {
  seq: number
  recordId: string
  offset: number
  length: number
  digest: string
  tombstoned: boolean
}

export type FramedStreamObserve =
  | 'missing'
  | 'unchanged'
  | {
      generation: string | number
      entries: FramedStreamEntry[]
      byteEnd: number
      stamp: FramedStreamStamp
    }
  | { unobservable: { code: string; telemetryCode?: string } }

/** densable leftover `mn` @207360287. */
const FRAMED_SCAN_MAX_RECORDS = 2_000_000
/** densable leftover `Gr` @207360246. */
const FRAMED_SCAN_CHUNK_BYTES = 4_194_304
/** densable leftover `kp` @207360312. */
const FRAMED_SCAN_RETRIES = 2
/** densable leftover `Rp` @207360330. */
const FRAMED_TAIL_HASH_BYTES = 4096
/** densable leftover `Sp` @207360338. */
const SCAN_COUNT_CACHE_CAP = 64
/** densable leftover `Kp` @207360353 — `hu` screened-sessionLog cap. */
const SCREENED_SESSION_LOG_CAP = 32
/** densable leftover `Pi` @207360261 — `gn` tail window. */
const FRAMED_LIVE_TAIL_CHUNK_BYTES = 65_536
/**
 * densable leftover `kr`=`K6c`=`Kn`=`E` @207293000 — `Ki`/`fu`/`gu` default
 * view budget. Barrel `K6c as kr`; `var E=268435456; Kn=E`.
 */
export const FRAMED_VIEW_BUDGET_BYTES = 268_435_456
/** densable leftover `St` @207360298 — `xp` `maxSingleReadBytes`. */
const FRAMED_MAX_SINGLE_READ_BYTES = 2_147_479_552
/** densable leftover `Le` @207227223 — `Xn` → Unavailable. */
const TRANSIENT_FS_CODES = new Set([
  'EAGAIN',
  'EBUSY',
  'EMFILE',
  'ENFILE',
  'ENOSPC',
  'EDQUOT',
  'ENOMEM',
])

type FramedUnobservable = {
  unobservable: { code: string; telemetryCode?: string }
}

/** densable leftover `cn` @207344553. */
function framedScanEntry(start: number, length: number): FramedStreamEntry {
  return {
    seq: start,
    recordId: String(start),
    offset: start,
    length,
    digest: '',
    tombstoned: false,
  }
}

/** densable leftover `C` @207230127 — identity usable. */
function inodeUsable(inode: bigint): boolean {
  return inode !== 0n && inode !== -1n && inode !== 0xffffffffffffffffn
}

/** densable leftover `ya` @207230254 — `mtimeNs` → ms. */
function mtimeNsToMs(ns: bigint): number {
  let sec = ns / 1_000_000_000n
  if (sec * 1_000_000_000n > ns) sec -= 1n
  return Number(sec) * 1000 + Number(ns - sec * 1_000_000_000n) / 1e6
}

/** densable leftover `Xn`/`Le` @207227146. */
function unobservableFromFs(error: unknown): FramedUnobservable {
  const telemetryCode = getErrnoCode(error)
  if (telemetryCode !== undefined && TRANSIENT_FS_CODES.has(telemetryCode)) {
    return { unobservable: { code: 'Unavailable', telemetryCode } }
  }
  return {
    unobservable: {
      code: 'Failed',
      ...(telemetryCode !== undefined && { telemetryCode }),
    },
  }
}

/** densable leftover `du` @207336147. */
async function retryWhile<T>(
  opts: { retries?: number } | undefined,
  run: () => Promise<T>,
  pred: (value: T) => boolean,
): Promise<T> {
  const retries = opts?.retries ?? FRAMED_SCAN_RETRIES
  for (let i = 0; ; i++) {
    const value = await run()
    if (!pred(value) || i >= retries) return value
  }
}

/** densable leftover `xi` @207336252. */
function isUnavailableEagain(value: FramedStreamObserve): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'unobservable' in value &&
    value.unobservable.code === 'Unavailable' &&
    value.unobservable.telemetryCode === 'EAGAIN'
  )
}

/** densable leftover `yr` / `Me`. */
function scanRecordBudgetError(): Error {
  return Object.assign(
    Error('refusing to scan a stream log past the record-count budget'),
    { code: 'EFBIG' },
  )
}

function scanShrinkError(): Error {
  return Object.assign(
    Error('stream log shrank under a scan read; retry reads fresh'),
    { code: 'EAGAIN' },
  )
}

/**
 * densable leftover `Ii` @207349789 — `chunkBytes??Gr`, `maxRecords??mn`.
 * `"frame"` collects `cn` rows; `"count"` only tallies (`wp`).
 */
async function framedScanIi(
  handle: FileHandle,
  size: number,
  opts?: {
    chunkBytes?: number
    maxRecords?: number
    mode?: 'frame' | 'count'
    from?: number
    priorLines?: number
  },
): Promise<
  | {
      ok: true
      entries: FramedStreamEntry[]
      liveBytes: number
      lastLineStart: number | null
      recordCount: number
    }
  | { ok: false; error: unknown }
> {
  const chunkBytes = opts?.chunkBytes ?? FRAMED_SCAN_CHUNK_BYTES
  const maxRecords = opts?.maxRecords ?? FRAMED_SCAN_MAX_RECORDS
  const collect = opts?.mode !== 'count'
  const entries: FramedStreamEntry[] = []
  let recordCount = opts?.priorLines ?? 0
  let liveBytes = opts?.from ?? 0
  let lineStart = opts?.from ?? 0
  let lastLineStart: number | null = null
  const start = opts?.from ?? 0
  const buf = Buffer.alloc(Math.min(chunkBytes, Math.max(0, size - start)) || 1)
  const single = size - start <= buf.length
  let pos = start
  while (pos < size) {
    const want = Math.min(buf.length, size - pos)
    let bytesRead: number
    try {
      ;({ bytesRead } = await handle.read(buf, 0, want, pos))
    } catch (error) {
      return { ok: false, error }
    }
    if (bytesRead === 0) return { ok: false, error: scanShrinkError() }
    let from = 0
    for (;;) {
      const nl = buf.indexOf(10, from)
      if (nl === -1 || nl >= bytesRead) break
      if (recordCount >= maxRecords) {
        return { ok: false, error: scanRecordBudgetError() }
      }
      const end = pos + nl
      if (collect) entries.push(framedScanEntry(lineStart, end + 1 - lineStart))
      recordCount += 1
      lastLineStart = lineStart
      liveBytes = end + 1
      lineStart = end + 1
      from = nl + 1
    }
    if (single && pos === start && bytesRead === want) {
      return { ok: true, entries, liveBytes, lastLineStart, recordCount }
    }
    pos += bytesRead
  }
  return { ok: true, entries, liveBytes, lastLineStart, recordCount }
}

type FramedOpenHandle = {
  handle: FileHandle
  identity: DigestLogIdentity
  nlink: number
  size: number
  mode: number
  mtimeMs: number
  birthtimeMs: number
}

type FramedOpenError =
  | { kind: 'absent' }
  | { kind: 'fs'; error?: unknown }
  | { kind: 'classified'; error?: unknown }

type FramedOpenResult =
  | { ok: true; value: FramedOpenHandle }
  | { ok: false; error: FramedOpenError }

/** densable leftover `Jn` @207359759. */
function framedViewBudgetError(): Error {
  return Object.assign(
    Error('refusing to materialize a stream view over the byte budget'),
    { code: 'EFBIG' },
  )
}

/** densable leftover `Or` @207360000 — rewritten / torn last byte. */
function framedRewriteError(): Error {
  return Object.assign(
    Error(
      'stream log was rewritten in place under a scan read; retry reads fresh',
    ),
    { code: 'EAGAIN' },
  )
}

/**
 * densable leftover `Ee` @207325879 — `ke`/`open` + bigint `ce` wrap.
 * Official `ip()` only forwards `read`/`stat`/`close`; leftover uses the
 * FileHandle. Official non-file is `ENXIO`.
 */
async function openRegularFramedEe(path: string): Promise<FramedOpenResult> {
  const opened = await openRegularFile(path, fsConstants.O_RDONLY)
  if (!opened.ok) return opened
  const handle = opened.value
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) {
      await handle.close().catch(() => undefined)
      return {
        ok: false,
        error: {
          kind: 'fs',
          error: Object.assign(Error('ENXIO'), { code: 'ENXIO' }),
        },
      }
    }
    return {
      ok: true,
      value: {
        handle,
        identity: toDigestLogIdentity(info),
        nlink: Number(info.nlink),
        size: Number(info.size),
        mode: Number(info.mode),
        mtimeMs: mtimeNsToMs(info.mtimeNs),
        birthtimeMs: mtimeNsToMs(info.birthtimeNs),
      },
    }
  } catch (error) {
    await handle.close().catch(() => undefined)
    return { ok: false, error: { kind: 'fs', error } }
  }
}

/** densable leftover `da` @207354200 — `te` + `ue`. */
function isScreenedSessionLogIdentity(
  screened: Map<string, DigestLogIdentity>,
  path: string,
  identity: DigestLogIdentity,
): boolean {
  return (
    inodeUsable(BigInt(identity.inode)) &&
    isSameDigestLogIdentity(screened.get(path), identity)
  )
}

/** densable leftover `hu` @207354250 — cap `Kp`. */
function rememberScreenedSessionLog(
  screened: Map<string, DigestLogIdentity>,
  path: string,
  identity: DigestLogIdentity,
): void {
  screened.delete(path)
  if (!inodeUsable(BigInt(identity.inode))) return
  screened.set(path, identity)
  if (screened.size > SCREENED_SESSION_LOG_CAP) {
    const first = screened.keys().next()
    if (!first.done) screened.delete(first.value)
  }
}

function hopsKind(kind: PathEnsureKind): FramedOpenError {
  return kind.kind === 'absent' ? { kind: 'absent' } : { kind: 'fs' }
}

/**
 * densable leftover `Ft` @207355400 — non-`sessionLog` is `Ee`.
 * `sessionLog` screens via leftover `$r` + `da`/`hu`. Official `j(n,le)`:
 * `le`=`tfd`=`be`=`"LeafMoved"` @205147919.
 */
async function openFramedStreamFt(
  host: DigestHost,
  key: Record<string, unknown>,
  path: string,
): Promise<FramedOpenResult> {
  if (key.namespace !== 'sessionLog') return openRegularFramedEe(path)
  const screened = host.screenedSessionLogs
  const cached = screened.has(path)
  if (!cached) {
    const hops = await ensureDirectoryTreeForPath(path, undefined, false)
    if (hops !== undefined) return { ok: false, error: hopsKind(hops) }
  }
  const opened = await openRegularFramedEe(path)
  if (!opened.ok) {
    if (!cached) return opened
    screened.delete(path)
    const hops = await ensureDirectoryTreeForPath(path, undefined, false)
    return {
      ok: false,
      error: hops !== undefined ? hopsKind(hops) : opened.error,
    }
  }
  const handle = opened.value
  const fail = async (error: FramedOpenError): Promise<FramedOpenResult> => {
    await handle.handle.close().catch(() => undefined)
    return { ok: false, error }
  }
  if (cached && isScreenedSessionLogIdentity(screened, path, handle.identity)) {
    return opened
  }
  screened.delete(path)
  const hops = await ensureDirectoryTreeForPath(path, undefined, true)
  if (hops !== undefined) return fail(hopsKind(hops))
  try {
    const info = await lstat(path, { bigint: true })
    if (!isSameDigestLogIdentity(toDigestLogIdentity(info), handle.identity)) {
      return fail({
        kind: 'fs',
        error: Object.assign(Error('LeafMoved'), { code: 'LeafMoved' }),
      })
    }
  } catch (error) {
    if (!isENOENT(error)) return fail({ kind: 'fs', error })
    return fail({ kind: 'fs' })
  }
  if (handle.nlink === 1) {
    rememberScreenedSessionLog(screened, path, handle.identity)
  }
  return opened
}

function mapFramedOpenToObserve(opened: FramedOpenResult): FramedStreamObserve {
  if (opened.ok) {
    return { unobservable: { code: 'Failed' } }
  }
  if (opened.error.kind === 'absent') return 'missing'
  return unobservableFromFs(
    opened.error.kind === 'fs' ? opened.error.error : opened.error,
  )
}

function mapFramedOpenToResult(
  opened: FramedOpenResult,
): StorageV5Result<never> {
  if (opened.ok) return err('Failed')
  if (opened.error.kind === 'absent') return err('NotFound')
  return mappedScanErr(
    opened.error.kind === 'fs' ? opened.error.error : opened.error,
  )
}

/**
 * densable leftover `Li`=`Sr`=`P6c` @207285604 — range / tail clamp.
 */
function framedReadRangeLi(
  req: { offset?: number; length?: number; tail?: number },
  liveBytes: number,
): { start: number; end: number } {
  if ('tail' in req && req.tail !== undefined) {
    return { start: Math.max(0, liveBytes - req.tail), end: liveBytes }
  }
  const offset = req.offset ?? 0
  return {
    start: Math.min(offset, liveBytes),
    end:
      req.length === undefined
        ? liveBytes
        : Math.min(offset + req.length, liveBytes),
  }
}

type FramedLiveTail = {
  liveBytes: number
  chunk: Buffer
  chunkStart: number
  chunkFilled: number
}

/** densable leftover `gn` @207340570. */
async function readFramedLiveTailGn(
  opened: FramedOpenHandle,
  opts?: { chunkBytes?: number },
): Promise<
  { ok: true; value: FramedLiveTail } | { ok: false; error: FramedOpenError }
> {
  const n = opts?.chunkBytes ?? FRAMED_LIVE_TAIL_CHUNK_BYTES
  const chunk = Buffer.allocUnsafe(Math.min(n, opened.size) || 1)
  let i = opened.size
  while (i > 0) {
    const o = Math.max(0, i - chunk.length)
    const a = i - o
    let bytesRead: number
    try {
      ;({ bytesRead } = await opened.handle.read(chunk, 0, a, o))
    } catch (error) {
      return { ok: false, error: { kind: 'fs', error } }
    }
    if (bytesRead < a) {
      return { ok: false, error: { kind: 'fs', error: scanShrinkError() } }
    }
    const l = chunk.lastIndexOf(10, a - 1)
    if (l !== -1) {
      return {
        ok: true,
        value: {
          liveBytes: o + l + 1,
          chunk,
          chunkStart: o,
          chunkFilled: a,
        },
      }
    }
    i = o
  }
  return {
    ok: true,
    value: { liveBytes: 0, chunk, chunkStart: 0, chunkFilled: 0 },
  }
}

/** densable leftover `cu` @207340220. */
async function readFramedSliceCu(
  opened: FramedOpenHandle,
  tail: FramedLiveTail | undefined,
  start: number,
  end: number,
): Promise<
  { ok: true; value: Buffer } | { ok: false; error: FramedOpenError }
> {
  const i = Buffer.allocUnsafe(end - start)
  if (
    tail !== undefined &&
    start >= tail.chunkStart &&
    end <= tail.chunkStart + tail.chunkFilled
  ) {
    tail.chunk.copy(i, 0, start - tail.chunkStart, end - tail.chunkStart)
    return { ok: true, value: i }
  }
  if (i.byteLength > 0) {
    let bytesRead: number
    try {
      ;({ bytesRead } = await opened.handle.read(i, 0, i.byteLength, start))
    } catch (error) {
      return { ok: false, error: { kind: 'fs', error } }
    }
    if (bytesRead < i.byteLength) {
      return { ok: false, error: { kind: 'fs', error: scanShrinkError() } }
    }
  }
  return { ok: true, value: i }
}

export type FramedRangeRead = {
  bytes: Uint8Array
  version: string
  totalBytes: number
  mtimeMs: number
}

/**
 * densable leftover `xp` @2073428xx — `gn`/`Li`/`cu`; torn last byte → `Or`.
 */
async function readFramedRangeXp(
  opened: FramedOpenHandle,
  req: { offset?: number; length?: number; tail?: number },
  viewBudget: number,
  opts?: { chunkBytes?: number; maxSingleReadBytes?: number },
): Promise<
  { ok: true; value: FramedRangeRead } | { ok: false; error: FramedOpenError }
> {
  const tail = await readFramedLiveTailGn(opened, opts)
  if (!tail.ok) return tail
  const { liveBytes } = tail.value
  const { start, end } = framedReadRangeLi(req, liveBytes)
  const maxRead = opts?.maxSingleReadBytes ?? FRAMED_MAX_SINGLE_READ_BYTES
  if (end - start > Math.min(viewBudget, maxRead)) {
    return {
      ok: false,
      error: { kind: 'classified', error: framedViewBudgetError() },
    }
  }
  const slice = await readFramedSliceCu(opened, tail.value, start, end)
  if (!slice.ok) return slice
  const bytes = slice.value
  if (
    bytes.byteLength > 0 &&
    end === liveBytes &&
    bytes[bytes.byteLength - 1] !== 10
  ) {
    return { ok: false, error: { kind: 'fs', error: framedRewriteError() } }
  }
  return {
    ok: true,
    value: {
      bytes: new Uint8Array(bytes),
      totalBytes: liveBytes,
      mtimeMs: opened.mtimeMs,
      version: framedScanVersion(
        {
          device: BigInt(opened.identity.device),
          inode: BigInt(opened.identity.inode),
        },
        liveBytes,
        opened.mtimeMs,
      ),
    },
  }
}

/**
 * densable leftover `gu`/`Op` @207342738 — `uu` → `Ft` → `xp`.
 */
export async function readFramedRangeGu(
  host: DigestHost,
  key: Record<string, unknown>,
  path: string,
  req: { offset?: number; length?: number; tail?: number },
  viewBudget: number = FRAMED_VIEW_BUDGET_BYTES,
  opts?: { chunkBytes?: number; maxSingleReadBytes?: number; retries?: number },
): Promise<
  { ok: true; value: FramedRangeRead } | { ok: false; error: FramedOpenError }
> {
  return retryWhile(
    opts,
    async () => {
      const opened = await openFramedStreamFt(host, key, path)
      if (!opened.ok) return opened
      try {
        return await readFramedRangeXp(opened.value, req, viewBudget, opts)
      } finally {
        await opened.value.handle.close().catch(() => undefined)
      }
    },
    value =>
      !value.ok &&
      value.error.kind === 'fs' &&
      getErrnoCode(value.error.error) === 'EAGAIN',
  )
}

export type ValueReadBytes = {
  bytes: Uint8Array
  size: number
  mtimeMs: number
  createdMs?: number
  version?: string
}

/**
 * densable leftover `dr` @207228280 — classified fs messages for `ue`.
 */
function classifyValueFsMessageDr(code: string): Error {
  switch (code) {
    case 'ELOOP':
      return Error('refusing a symlinked path')
    case 'ENXIO':
      return Error('refusing a non-regular file')
    case 'EISDIR':
      return Error('refusing a directory at the leaf')
    case 'ENOTDIR':
      return Error('refusing a non-directory node on a write path')
    case 'EFBIG':
      return Error('refusing a file over the size cap')
    case 'OtherNames':
      return Error('refusing a value that has a second name (hard link)')
    case 'LeafMoved':
      return Error(
        'refusing a value whose opened object is no longer at its key',
      )
    case 'HardeningUnavailable':
      return Error('refusing a hardened read the host cannot verify')
    default:
      return Error(code)
  }
}

/**
 * densable leftover `ue`=`e8c` @207228190 — `Object.assign(dr(n),{code,path})`.
 */
function wrapValueFsErrorUe(path: string, code: string): Error {
  return Object.assign(classifyValueFsMessageDr(code), { code, path })
}

/**
 * densable leftover `we`=`ga`=`f8c` @207228251 — `ue(e,oe)`,
 * `oe`=`qfd`=`ye`=`"OtherNames"`.
 */
function hardLinkValueErrorWe(path: string): FramedOpenError {
  return { kind: 'fs', error: wrapValueFsErrorUe(path, 'OtherNames') }
}

type ValueIdentityStat = {
  ino: bigint
  dev: bigint
  nlink: bigint
  isFile(): boolean
}

type ValueIdentityCheck =
  | { ok: true; value: true | false | 'unavailable' | 'otherNames' }
  | { ok: false; error: FramedOpenError }

/**
 * densable leftover `u` @207226400 — ENOENT/ENOTDIR → absent.
 */
async function wrapValueFsOp<T>(
  op: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: FramedOpenError }> {
  try {
    return { ok: true, value: await op }
  } catch (error) {
    const code = getErrnoCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, error: { kind: 'absent' } }
    }
    return { ok: false, error: { kind: 'fs', error } }
  }
}

/**
 * densable leftover `ve` @207229681 — path lstat vs opened fstat.
 */
function sameValueIdentityVe(
  pathStat:
    | { ok: true; value: ValueIdentityStat }
    | { ok: false; error: FramedOpenError },
  opened: ValueIdentityStat,
): ValueIdentityCheck {
  if (!pathStat.ok) {
    return pathStat.error.kind === 'absent'
      ? { ok: true, value: false }
      : pathStat
  }
  if (!pathStat.value.isFile()) return { ok: true, value: false }
  if (
    !inodeUsable(opened.ino) ||
    !inodeUsable(pathStat.value.ino) ||
    opened.nlink === 0n ||
    pathStat.value.nlink === 0n
  ) {
    return { ok: true, value: 'unavailable' }
  }
  return {
    ok: true,
    value:
      pathStat.value.ino === opened.ino && pathStat.value.dev === opened.dev,
  }
}

/**
 * densable leftover `He`/`gr`=`i8c` @207230022 — first call pins
 * `available=!1`. `/proc/self/fd` only runs when a host already set true.
 */
const procFdCapabilityGr: { available?: boolean } = {}

async function probeProcFdAvailableGr(): Promise<
  { ok: true; value: boolean } | { ok: false; error: FramedOpenError }
> {
  if (procFdCapabilityGr.available !== undefined) {
    return { ok: true, value: procFdCapabilityGr.available }
  }
  procFdCapabilityGr.available = false
  return { ok: true, value: false }
}

/**
 * densable leftover `Se`=`ma`=`h8c` @207228950 — `gr` then `/proc/self/fd`
 * or portable `ve` + `realpath(dirname)`.
 */
async function confirmHardenedValueIdentitySe(
  handle: FileHandle,
  hardened: string,
): Promise<ValueIdentityCheck> {
  const cap = await probeProcFdAvailableGr()
  if (!cap.ok) return cap
  if (cap.value) {
    const linked = await wrapValueFsOp(readlink(`/proc/self/fd/${handle.fd}`))
    if (linked.ok) {
      return {
        ok: true,
        value:
          !linked.value.endsWith(' (deleted)') && linked.value === hardened,
      }
    }
    if (
      linked.error.kind === 'fs' &&
      TRANSIENT_FS_CODES.has(getErrnoCode(linked.error.error) ?? '')
    ) {
      return linked
    }
    return {
      ok: true,
      value:
        linked.error.kind === 'fs' &&
        getErrnoCode(linked.error.error) === 'ENAMETOOLONG'
          ? false
          : 'unavailable',
    }
  }
  const [pathStat, opened] = await Promise.all([
    wrapValueFsOp(lstat(hardened, { bigint: true })),
    wrapValueFsOp(handle.stat({ bigint: true })),
  ])
  if (!opened.ok) return opened
  const first = sameValueIdentityVe(pathStat, opened.value)
  if (!first.ok || first.value !== true) return first
  const parent = await wrapValueFsOp(realpath(dirname(hardened)))
  if (!parent.ok) {
    return parent.error.kind === 'absent' ? { ok: true, value: false } : parent
  }
  if (parent.value !== dirname(hardened)) return { ok: true, value: false }
  const again = await wrapValueFsOp(lstat(hardened, { bigint: true }))
  const second = sameValueIdentityVe(again, opened.value)
  if (!second.ok || second.value !== true) return second
  return (pathStat.ok && pathStat.value.nlink > 1n) ||
    (again.ok && again.value.nlink > 1n) ||
    opened.value.nlink > 1n
    ? { ok: true, value: 'otherNames' }
    : { ok: true, value: true }
}

/**
 * densable leftover `Me` @207282930 — refuse/`ke` or follow `open`;
 * hardened `n` uses leftover `Fe`=`gr` then `le`=`LeafMoved` when
 * `join(realpath(dirname), basename)` mismatches. After open: `we` on
 * `nlink>1`, `Y` on `nlink===0`, leftover `Se`=`ma`.
 */
async function openValueReadMe<T>(
  path: string,
  policy: 'follow' | 'refuse',
  hardened: string | undefined,
  read: (
    handle: FileHandle,
    first: {
      size: number
      mtimeMs: number
      birthtimeMs: number
      mtimeNs: bigint
      ctimeNs: bigint
    },
  ) => Promise<{ ok: true; value: T } | { ok: false; error: FramedOpenError }>,
): Promise<{ ok: true; value: T } | { ok: false; error: FramedOpenError }> {
  if (hardened !== undefined) {
    const cap = await probeProcFdAvailableGr()
    if (!cap.ok) return cap
    if (!cap.value) {
      try {
        const st = await lstat(path)
        if (st.isSymbolicLink()) {
          return {
            ok: false,
            error: { kind: 'fs', error: wrapValueFsErrorUe(path, 'ELOOP') },
          }
        }
        const parent = await realpath(dirname(path))
        if (join(parent, basename(path)) !== hardened) {
          return {
            ok: false,
            error: {
              kind: 'fs',
              error: wrapValueFsErrorUe(path, 'LeafMoved'),
            },
          }
        }
      } catch (error) {
        if (!isENOENT(error)) return { ok: false, error: { kind: 'fs', error } }
      }
    }
  }
  const opened =
    policy === 'refuse' || hardened !== undefined
      ? await openRegularFile(path, fsConstants.O_RDONLY)
      : await open(path, fsConstants.O_RDONLY)
          .then(handle => ({ ok: true as const, value: handle }))
          .catch(error =>
            isENOENT(error)
              ? { ok: false as const, error: { kind: 'absent' as const } }
              : {
                  ok: false as const,
                  error: { kind: 'fs' as const, error },
                },
          )
  if (!opened.ok) return opened
  const handle = opened.value
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) {
      return {
        ok: false,
        error: { kind: 'fs', error: wrapValueFsErrorUe(path, 'ENXIO') },
      }
    }
    if (hardened !== undefined) {
      if (info.nlink > 1) {
        return { ok: false, error: hardLinkValueErrorWe(path) }
      }
      if (info.nlink === 0n) {
        return {
          ok: false,
          error: {
            kind: 'fs',
            error: wrapValueFsErrorUe(path, 'HardeningUnavailable'),
          },
        }
      }
      const confirmed = await confirmHardenedValueIdentitySe(handle, hardened)
      if (!confirmed.ok) return confirmed
      if (confirmed.value !== true) {
        const code =
          confirmed.value === 'unavailable'
            ? 'HardeningUnavailable'
            : confirmed.value === 'otherNames'
              ? 'OtherNames'
              : 'LeafMoved'
        return {
          ok: false,
          error: { kind: 'fs', error: wrapValueFsErrorUe(path, code) },
        }
      }
    }
    return await read(handle, {
      size: Number(info.size),
      mtimeMs: mtimeNsToMs(info.mtimeNs),
      birthtimeMs: mtimeNsToMs(info.birthtimeNs),
      mtimeNs: info.mtimeNs,
      ctimeNs: info.ctimeNs,
    })
  } catch (error) {
    return { ok: false, error: { kind: 'fs', error } }
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/**
 * densable leftover `Pl`=`jn`=`Q6c` @207285604 — `Me` + `Li`/`Sr` + budget `E`.
 */
export async function readValueRangePl(
  path: string,
  policy: 'follow' | 'refuse',
  req: { offset?: number; length?: number; tail?: number },
  hardened?: string,
): Promise<
  { ok: true; value: ValueReadBytes } | { ok: false; error: FramedOpenError }
> {
  return openValueReadMe(path, policy, hardened, async (handle, first) => {
    const { size, mtimeMs, birthtimeMs: createdMs } = first
    const { start, end } = framedReadRangeLi(req, size)
    if (end - start > FRAMED_VIEW_BUDGET_BYTES) {
      return {
        ok: false,
        error: { kind: 'classified', error: framedViewBudgetError() },
      }
    }
    const bytes = new Uint8Array(end - start)
    let m = 0
    while (m < bytes.byteLength) {
      const { bytesRead } = await handle.read(
        bytes,
        m,
        bytes.byteLength - m,
        start + m,
      )
      if (bytesRead === 0) break
      m += bytesRead
    }
    return {
      ok: true,
      value: {
        bytes: m === bytes.byteLength ? bytes : bytes.slice(0, m),
        size,
        mtimeMs,
        createdMs,
      },
    }
  })
}

/**
 * densable leftover `se`=`Gn`=`N6c` @207283900 — `Me` + `Er`/`wr` + budget `E`.
 */
export async function readValueWholeSe(
  path: string,
  policy: 'follow' | 'refuse',
  hardened?: string,
): Promise<
  { ok: true; value: ValueReadBytes } | { ok: false; error: FramedOpenError }
> {
  return openValueReadMe(path, policy, hardened, async (handle, first) => {
    const { size, mtimeMs, birthtimeMs: createdMs } = first
    if (size > FRAMED_VIEW_BUDGET_BYTES) {
      return {
        ok: false,
        error: { kind: 'classified', error: framedViewBudgetError() },
      }
    }
    const raw = await handle.readFile()
    let bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    const again = await handle.stat({ bigint: true })
    // densable leftover inner `kr(e,r)` @207284778: size|mtimeNs|ctimeNs.
    const drifted =
      Number(again.size) !== first.size ||
      again.mtimeNs !== first.mtimeNs ||
      again.ctimeNs !== first.ctimeNs ||
      again.size !== BigInt(bytes.byteLength)
    if (drifted) {
      if (Number(again.size) > FRAMED_VIEW_BUDGET_BYTES) {
        return {
          ok: false,
          error: { kind: 'classified', error: framedViewBudgetError() },
        }
      }
      const grown = await handle.readFile()
      bytes = new Uint8Array(grown.buffer, grown.byteOffset, grown.byteLength)
    }
    if (bytes.byteLength > FRAMED_VIEW_BUDGET_BYTES) {
      return {
        ok: false,
        error: { kind: 'classified', error: framedViewBudgetError() },
      }
    }
    return {
      ok: true,
      value: {
        bytes,
        size: bytes.byteLength,
        mtimeMs,
        createdMs,
        version: hashContentVersion(bytes),
      },
    }
  })
}

/**
 * densable leftover `Ou` @207359054 — `xi` → `Ft`/`Ee`/`te` → `Ii(..., "frame")`.
 */
async function observeFramedStreamOu(
  host: DigestHost,
  key: Record<string, unknown>,
  path: string,
  stamp?: FramedStreamStamp,
): Promise<FramedStreamObserve> {
  return retryWhile(
    undefined,
    () => observeFramedStreamOnce(host, key, path, stamp),
    value => isUnavailableEagain(value),
  )
}

async function observeFramedStreamOnce(
  host: DigestHost,
  key: Record<string, unknown>,
  path: string,
  stamp?: FramedStreamStamp,
): Promise<FramedStreamObserve> {
  const opened = await openFramedStreamFt(host, key, path)
  if (!opened.ok) return mapFramedOpenToObserve(opened)
  const handle = opened.value.handle
  try {
    const identity = {
      device: BigInt(opened.value.identity.device),
      inode: BigInt(opened.value.identity.inode),
    }
    const usable = inodeUsable(identity.inode)
    const generation = usable
      ? `scan:${String(identity.device)}:${String(identity.inode)}`
      : -1
    const size = opened.value.size
    const mtimeMs = opened.value.mtimeMs
    if (
      usable &&
      stamp !== undefined &&
      stamp.generation === generation &&
      stamp.size === size &&
      stamp.mtimeMs === mtimeMs
    ) {
      return 'unchanged'
    }
    const scanned = await framedScanIi(handle, size)
    if (!scanned.ok) {
      if (isENOENT(scanned.error)) return 'missing'
      return unobservableFromFs(scanned.error)
    }
    return {
      generation,
      entries: scanned.entries,
      byteEnd: scanned.liveBytes,
      stamp: { generation, size, mtimeMs },
    }
  } catch (error) {
    if (isENOENT(error)) return 'missing'
    return unobservableFromFs(error)
  } finally {
    await handle.close().catch(() => undefined)
  }
}

export type FramedStreamStat = {
  headSeq: number | null
  recordCount: number
  version: string
  size: number
  tornTailBytes: number
}

/** densable leftover `yn` @207340982. */
function framedScanVersion(
  identity: { device: bigint; inode: bigint },
  liveBytes: number,
  mtimeMs: number,
): string {
  return `scan:${identity.device}:${identity.inode}:${liveBytes}:${mtimeMs}`
}

/** densable leftover `Jd` @207338619. */
function rememberScanCount(
  host: DigestHost,
  path: string,
  row: ScanCountCacheEntry,
): void {
  host.scanCountCache.delete(path)
  host.scanCountCache.set(path, row)
  if (host.scanCountCache.size > SCAN_COUNT_CACHE_CAP) {
    const first = host.scanCountCache.keys().next()
    if (!first.done) host.scanCountCache.delete(first.value)
  }
}

/** densable leftover `Qo` @207338193 — tail `xr` / leftover `S`. */
async function hashFramedTail(
  handle: FileHandle,
  liveBytes: number,
): Promise<{ ok: true; value: string } | { ok: false; error: unknown }> {
  const start = Math.max(0, liveBytes - FRAMED_TAIL_HASH_BYTES)
  const length = liveBytes - start
  if (length === 0)
    return { ok: true, value: hashContentVersion(new Uint8Array()) }
  const buf = Buffer.alloc(length)
  try {
    const read = await handle.read(buf, 0, length, start)
    if (read.bytesRead < length) return { ok: false, error: scanShrinkError() }
  } catch (error) {
    return { ok: false, error }
  }
  return { ok: true, value: hashContentVersion(buf) }
}

function mappedScanErr(error: unknown): StorageV5Result<never> {
  const mapped = unobservableFromFs(error)
  return err(mapped.unobservable.code, {
    telemetryCode: mapped.unobservable.telemetryCode,
  })
}

function isXiRetryResult(value: StorageV5Result<unknown>): boolean {
  return (
    !value.ok &&
    value.error.code === 'Unavailable' &&
    value.error.telemetryCode === 'EAGAIN'
  )
}

/** densable leftover `uu` @207336359. */
function isUuFsEagain(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'kind' in error &&
    (error as { kind?: string }).kind === 'fs' &&
    getErrnoCode((error as { error?: unknown }).error) === 'EAGAIN'
  )
}

/** densable leftover `ea` @207338429. */
function framedCountView(
  size: number,
  identity: { device: bigint; inode: bigint },
  mtimeMs: number,
  counted: {
    lines: number
    lastLineStart: number | null
    countedLiveBytes: number
  },
): FramedStreamStat {
  return {
    headSeq: counted.lastLineStart,
    recordCount: counted.lines,
    version: framedScanVersion(identity, counted.countedLiveBytes, mtimeMs),
    size: counted.countedLiveBytes,
    tornTailBytes: size - counted.countedLiveBytes,
  }
}

/**
 * densable leftover `wp` @207336677 — `Ft`/`Ee` + cache/`Qo`/`Fp` + `Ii(...,"count")`.
 */
async function countFramedStreamWp(
  host: DigestHost,
  key: Record<string, unknown>,
  path: string,
): Promise<StorageV5Result<FramedStreamStat>> {
  const opened = await openFramedStreamFt(host, key, path)
  if (!opened.ok) return mapFramedOpenToResult(opened)
  const handle = opened.value.handle
  try {
    const identity = {
      device: BigInt(opened.value.identity.device),
      inode: BigInt(opened.value.identity.inode),
    }
    const size = opened.value.size
    const mtimeMs = opened.value.mtimeMs
    const cached = host.scanCountCache.get(path)
    const same =
      cached !== undefined &&
      inodeUsable(identity.inode) &&
      cached.device === identity.device &&
      cached.inode === identity.inode
    if (same && cached.sizeAt === size && cached.mtimeAt === mtimeMs) {
      if (cached.lines > FRAMED_SCAN_MAX_RECORDS) {
        return mappedScanErr(scanRecordBudgetError())
      }
      rememberScanCount(host, path, cached)
      return ok(framedCountView(size, identity, mtimeMs, cached))
    }
    if (same && size > cached.sizeAt) {
      const tail = await hashFramedTail(handle, cached.countedLiveBytes)
      if (!tail.ok) return mappedScanErr(tail.error)
      if (tail.value === cached.tailHash) {
        const added = await framedScanIi(handle, size, {
          mode: 'count',
          from: cached.countedLiveBytes,
          priorLines: cached.lines,
        })
        if (!added.ok) return mappedScanErr(added.error)
        const liveBytes =
          added.recordCount === cached.lines
            ? cached.countedLiveBytes
            : added.liveBytes
        let nextHash = cached.tailHash
        if (added.recordCount > cached.lines) {
          const hashed = await hashFramedTail(handle, liveBytes)
          if (!hashed.ok) return mappedScanErr(hashed.error)
          nextHash = hashed.value
        }
        const row: ScanCountCacheEntry = {
          device: identity.device,
          inode: identity.inode,
          sizeAt: size,
          mtimeAt: mtimeMs,
          countedLiveBytes: liveBytes,
          lines: added.recordCount,
          lastLineStart:
            added.recordCount === cached.lines
              ? cached.lastLineStart
              : added.lastLineStart,
          tailHash: nextHash,
        }
        if (row.lines > FRAMED_SCAN_MAX_RECORDS) {
          return mappedScanErr(scanRecordBudgetError())
        }
        rememberScanCount(host, path, row)
        return ok(framedCountView(size, identity, mtimeMs, row))
      }
    }
    const counted = await framedScanIi(handle, size, { mode: 'count' })
    if (!counted.ok) return mappedScanErr(counted.error)
    const row = {
      countedLiveBytes: counted.liveBytes,
      lines: counted.recordCount,
      lastLineStart: counted.lastLineStart,
    }
    if (inodeUsable(identity.inode)) {
      const hashed = await hashFramedTail(handle, counted.liveBytes)
      if (!hashed.ok) return mappedScanErr(hashed.error)
      rememberScanCount(host, path, {
        ...row,
        device: identity.device,
        inode: identity.inode,
        sizeAt: size,
        mtimeAt: mtimeMs,
        tailHash: hashed.value,
      })
    }
    return ok(framedCountView(size, identity, mtimeMs, row))
  } catch (error) {
    if (isENOENT(error)) return err('NotFound')
    return mappedScanErr(error)
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** densable leftover `lu` @207336451 — `xi` → `wp`. */
async function countFramedStreamLu(
  host: DigestHost,
  key: Record<string, unknown>,
  path: string,
): Promise<StorageV5Result<FramedStreamStat>> {
  return retryWhile(
    undefined,
    () => countFramedStreamWp(host, key, path),
    value => isXiRetryResult(value),
  )
}

/**
 * densable leftover `fu`/`Lp` @207341329 — `uu` → whole framed read.
 */
export async function readFramedStreamFu(
  host: DigestHost,
  key: Record<string, unknown>,
  path: string,
): Promise<
  | { bytes: Uint8Array; version: string; size: number; mtimeMs: number }
  | undefined
> {
  const ran = await retryWhile(
    undefined,
    () => readFramedStreamLp(host, key, path),
    value => value === 'eagain',
  )
  return ran === 'eagain' || ran === 'absent' || ran === 'failed'
    ? undefined
    : ran
}

async function readFramedStreamLp(
  host: DigestHost,
  key: Record<string, unknown>,
  path: string,
): Promise<
  | { bytes: Uint8Array; version: string; size: number; mtimeMs: number }
  | 'absent'
  | 'failed'
  | 'eagain'
> {
  const opened = await openFramedStreamFt(host, key, path)
  if (!opened.ok) {
    if (opened.error.kind === 'absent') return 'absent'
    return isUuFsEagain(opened.error) ? 'eagain' : 'failed'
  }
  const handle = opened.value.handle
  try {
    const identity = {
      device: BigInt(opened.value.identity.device),
      inode: BigInt(opened.value.identity.inode),
    }
    const size = opened.value.size
    const mtimeMs = opened.value.mtimeMs
    const counted = await framedScanIi(handle, size, { mode: 'count' })
    if (!counted.ok) {
      if (isENOENT(counted.error)) return 'absent'
      return getErrnoCode(counted.error) === 'EAGAIN' ? 'eagain' : 'failed'
    }
    let bytes = new Uint8Array(0)
    if (counted.liveBytes > 0) {
      const buf = Buffer.alloc(counted.liveBytes)
      const read = await handle.read(buf, 0, counted.liveBytes, 0)
      if (read.bytesRead < counted.liveBytes) {
        return getErrnoCode(scanShrinkError()) === 'EAGAIN'
          ? 'eagain'
          : 'failed'
      }
      bytes = new Uint8Array(buf)
    }
    return {
      bytes,
      version: framedScanVersion(identity, bytes.byteLength, mtimeMs),
      size: bytes.byteLength,
      mtimeMs,
    }
  } catch (error) {
    if (isENOENT(error)) return 'absent'
    return getErrnoCode(error) === 'EAGAIN' ? 'eagain' : 'failed'
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** densable leftover `Ob` @207547246 — `or` → `Ou`, else `Ot`. */
export async function observeDigestIndexState(
  host: DigestHost,
  key: Record<string, unknown>,
  logPath: string,
  stamp?: FramedStreamStamp,
): Promise<
  | { generation: number; entries: DigestIndexEntry[] }
  | FramedStreamObserve
  | { unobservable: { code: string } }
> {
  if (key.namespace === 'history' || key.namespace === 'transcript') {
    return observeFramedStreamOu(host, key, logPath, stamp)
  }
  const layout = resolveDigestStreamLayout(host, key, logPath)
  if (!layout) return { unobservable: { code: 'InvalidArgument' } }
  const t = await loadDigestIndex(host, layout)
  if (!t.ok) return { unobservable: t.error }
  return t.value === 'missing'
    ? 'missing'
    : { generation: t.value.applyGeneration, entries: t.value.entries }
}

/** densable leftover `Qu` @207396685 — `Ve`→`lu`, else `Ot`. */
export async function getLogHeadStats(
  host: DigestHost,
  key: Record<string, unknown>,
  logPath: string,
): Promise<
  StorageV5Result<
    FramedStreamStat | { headSeq: number | null; recordCount: number }
  >
> {
  if (host.closed) return err('Unavailable')
  const i = validateStorageKey(key)
  if (i !== undefined) return { ok: false, error: { code: i.code } }
  if (isFramedDigestStreamKey(key)) {
    return countFramedStreamLu(host, key, logPath)
  }
  const layout = resolveDigestStreamLayout(host, key, logPath)
  if (!layout) return err('InvalidArgument')
  const t = await loadDigestIndex(host, layout)
  if (!t.ok) return t
  if (t.value === 'missing') return err('NotFound')
  return ok({
    headSeq: t.value.issuedSeq,
    recordCount: t.value.entries.filter(e => !e.tombstoned).length,
  })
}

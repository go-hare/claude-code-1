// ---------------------------------------------------------------------------
// readFileInRange — line-oriented file reader with two code paths
// ---------------------------------------------------------------------------
//
// Returns lines [offset, offset + maxLines) from a file.
//
// Fast path (regular files < 10 MB):
//   Opens the file, stats the fd, reads the whole file with readFile(),
//   then splits lines in memory.  This avoids the per-chunk async overhead
//   of createReadStream and is ~2x faster for typical source files.
//
// Streaming path (large files, pipes, devices, etc.):
//   Uses createReadStream with manual indexOf('\n') scanning.  Content is
//   only accumulated for lines inside the requested range — lines outside
//   the range are counted (for totalLines) but discarded, so reading line
//   1 of a 100 GB file won't balloon RSS.
//
//   All event handlers (streamOnOpen/Data/End) are module-level named
//   functions with zero closures.  State lives in a StreamState object;
//   handlers access it via `this`, bound at registration time.
//
//   Lifecycle: `open`, `end`, and `error` use .once() (auto-remove).
//   `data` fires until the stream ends or is destroyed — either way the
//   stream and state become unreachable together and are GC'd.
//
//   On error (including maxBytes exceeded), stream.destroy(err) emits
//   'error' → reject (passed directly to .once('error')).
//
// Both paths strip UTF-8 BOM and \r (CRLF → LF).
//
// mtime comes from fstat/stat on the already-open fd — no extra open().
//
// maxBytes behavior depends on options.truncateOnByteLimit:
//   false (default): legacy semantics — throws FileTooLargeError if the FILE
//     size (fast path) or total streamed bytes (streaming) exceed maxBytes.
//   true: caps SELECTED OUTPUT at maxBytes.  Stops at the last complete line
//     that fits; sets truncatedByBytes in the result.  Never throws.
// ---------------------------------------------------------------------------

import { constants as fsConstants, createReadStream, fstat } from 'fs'
import {
  type FileHandle,
  open as fsOpen,
  stat as fsStat,
  readFile,
} from 'fs/promises'
import { Readable } from 'stream'
import { formatFileSize } from './format.js'

const FAST_PATH_MAX_SIZE = 10 * 1024 * 1024 // 10 MB

/**
 * Official 2.1.332 #10 (`Wad = 20000` in `chunk-3bqxacbn.js`):
 * Default maximum time to wait for a writer on a named pipe (FIFO), such as a
 * `.env` mounted by a locked secrets manager, before failing the read.
 */
export const NAMED_PIPE_WRITER_WAIT_MS = 20_000
export const NAMED_PIPE_NO_WRITER_MESSAGE =
  'Nothing is writing to this pipe. Check that the app serving it is running and unlocked.'

export class NamedPipeTimeoutError extends Error {
  readonly shortMessage = 'Named pipe has no writer'
  constructor(message = NAMED_PIPE_NO_WRITER_MESSAGE) {
    super(message)
    this.name = 'NamedPipeTimeoutError'
  }
}

/**
 * Official 2.1.332 #10 (`gba` in `chunk-3bqxacbn.js`): create a Readable stream
 * over an open FIFO `FileHandle` opened with `O_NONBLOCK` that polls for data
 * and fails with `NamedPipeTimeoutError` if no writer sends data within
 * `writerWaitMs` (default 20 seconds).
 */
export function createPolledPipeReadable(
  handle: FileHandle,
  opts?: {
    writerWaitMs?: number
    signal?: AbortSignal
    closeHandleOnClose?: boolean
  },
): Readable {
  const writerWaitMs = opts?.writerWaitMs ?? NAMED_PIPE_WRITER_WAIT_MS
  const signal = opts?.signal
  const closeHandleOnClose = opts?.closeHandleOnClose ?? true
  const buf = Buffer.allocUnsafe(64 * 1024)
  let reading = false
  let sawWriter = false
  let timedOut = false
  let eagainCount = 0
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let handleClosed = false

  const closeHandle = (): void => {
    if (!closeHandleOnClose || handleClosed) return
    handleClosed = true
    void handle.close().catch(() => {})
  }

  const stream = new Readable({
    read() {
      if (reading || stream.destroyed) return
      reading = true
      handle
        .read(buf, 0, buf.length, null)
        .then(({ bytesRead }) => {
          reading = false
          if (stream.destroyed) return
          if (bytesRead === 0 && !sawWriter) {
            if (timedOut) {
              stream.destroy(new NamedPipeTimeoutError())
              return
            }
            pollTimer = setTimeout(() => {
              if (!stream.destroyed) stream._read(0)
            }, 1)
            pollTimer.unref?.()
            return
          }
          sawWriter = true
          eagainCount = 0
          if (bytesRead === 0) {
            stream.push(null)
            return
          }
          stream.push(Buffer.from(buf.subarray(0, bytesRead)))
        })
        .catch((err: unknown) => {
          reading = false
          const code =
            err && typeof err === 'object' && 'code' in err
              ? (err as { code?: unknown }).code
              : undefined
          if (!stream.destroyed && code === 'EAGAIN') {
            sawWriter = true
            const delayMs = ++eagainCount > 30_000 ? 50 : 1
            pollTimer = setTimeout(() => {
              if (!stream.destroyed) stream._read(0)
            }, delayMs)
            pollTimer.unref?.()
            return
          }
          stream.destroy(err instanceof Error ? err : new Error(String(err)))
        })
    },
  })

  const waitTimer = setTimeout(() => {
    timedOut = true
    if (!sawWriter && !stream.destroyed) {
      stream.destroy(new NamedPipeTimeoutError())
    }
  }, writerWaitMs)
  waitTimer.unref?.()

  const onAbort = (): void => {
    const reason = signal?.reason
    stream.destroy(
      reason instanceof Error ? reason : new Error('The operation was aborted'),
    )
  }

  if (signal) {
    if (signal.aborted) {
      onAbort()
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  }

  stream.once('close', () => {
    clearTimeout(waitTimer)
    if (pollTimer !== undefined) clearTimeout(pollTimer)
    if (signal) signal.removeEventListener('abort', onAbort)
    closeHandle()
  })

  return stream
}

/**
 * Official 2.1.321 #1879 (`QWe`):
 * Copy a single-line slice out of a large parent string so V8/JSC sliced-string
 * internals do not pin the entire multi-MB file buffer in memory for the rest
 * of the session.
 */
export function decoupleSlicedString(text: string): string {
  if (text.length === 0) return ''
  return Buffer.from(text, 'utf16le').toString('utf16le')
}

export type ReadFileRangeResult = {
  content: string
  lineCount: number
  totalLines: number
  totalBytes: number
  readBytes: number
  mtimeMs: number
  /** true when output was clipped to maxBytes under truncate mode */
  truncatedByBytes?: boolean
}

export class FileTooLargeError extends Error {
  constructor(
    public sizeInBytes: number,
    public maxSizeBytes: number,
  ) {
    super(
      `File content (${formatFileSize(sizeInBytes)}) exceeds maximum allowed size (${formatFileSize(maxSizeBytes)}). Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file.`,
    )
    this.name = 'FileTooLargeError'
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Official 2.1.332 #10 (`glt` -> `Y` -> `gba`): read lines `[offset, offset + maxLines)`
 * from an already-open FIFO `FileHandle` (opened with `O_NONBLOCK`) using the
 * 20-second `createPolledPipeReadable` wait/read loop. Caller retains handle
 * ownership (`closeHandleOnClose: false`).
 */
export async function readFifoHandleInRange(
  handle: FileHandle,
  mtimeMs: number,
  offset = 0,
  maxLines?: number,
  maxBytes?: number,
  signal?: AbortSignal,
  opts?: {
    writerWaitMs?: number
    truncateOnByteLimit?: boolean
  },
): Promise<ReadFileRangeResult> {
  const pipeStream = createPolledPipeReadable(handle, {
    writerWaitMs: opts?.writerWaitMs ?? NAMED_PIPE_WRITER_WAIT_MS,
    signal,
    closeHandleOnClose: false,
  })
  pipeStream.setEncoding('utf8')
  return readFileInRangeFromStream(
    pipeStream,
    mtimeMs,
    offset,
    maxLines,
    maxBytes,
    opts?.truncateOnByteLimit ?? false,
    0,
  )
}

export async function readFileInRange(
  filePath: string,
  offset = 0,
  maxLines?: number,
  maxBytes?: number,
  signal?: AbortSignal,
  options?: {
    truncateOnByteLimit?: boolean
    polledPipe?: { writerWaitMs?: number }
  },
): Promise<ReadFileRangeResult> {
  signal?.throwIfAborted()
  const truncateOnByteLimit = options?.truncateOnByteLimit ?? false

  // stat to decide the code path and guard against OOM.
  // For regular files under 10 MB: readFile + in-memory split (fast).
  // Everything else (large files, FIFOs, devices): streaming.
  const stats = await fsStat(filePath)

  if (stats.isDirectory()) {
    throw new Error(
      `EISDIR: illegal operation on a directory, read '${filePath}'`,
    )
  }

  // Official 2.1.332 #10: open named pipes (FIFOs) non-blockingly and fail
  // cleanly after 20s (or options.polledPipe.writerWaitMs) if nothing writes.
  if (stats.isFIFO()) {
    const openFlags =
      process.platform === 'win32'
        ? 'r'
        : fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0)
    const handle = await fsOpen(filePath, openFlags)
    const pipeStream = createPolledPipeReadable(handle, {
      writerWaitMs:
        options?.polledPipe?.writerWaitMs ?? NAMED_PIPE_WRITER_WAIT_MS,
      signal,
      closeHandleOnClose: true,
    })
    pipeStream.setEncoding('utf8')
    return readFileInRangeFromStream(
      pipeStream,
      stats.mtimeMs,
      offset,
      maxLines,
      maxBytes,
      truncateOnByteLimit,
      0,
    )
  }

  if (stats.isFile() && stats.size < FAST_PATH_MAX_SIZE) {
    if (
      !truncateOnByteLimit &&
      maxBytes !== undefined &&
      stats.size > maxBytes
    ) {
      throw new FileTooLargeError(stats.size, maxBytes)
    }

    // For targeted reads of moderately large files, prefer streaming to
    // avoid loading the full file into memory when only a slice is needed.
    const isTargetedRead = offset > 0 || maxLines !== undefined
    if (isTargetedRead && stats.size > FAST_PATH_MAX_SIZE / 4) {
      return readFileInRangeStreaming(
        filePath,
        offset,
        maxLines,
        maxBytes,
        truncateOnByteLimit,
        stats.size,
        signal,
      )
    }

    const text = await readFile(filePath, { encoding: 'utf8', signal })
    return readFileInRangeFast(
      text,
      stats.mtimeMs,
      offset,
      maxLines,
      truncateOnByteLimit ? maxBytes : undefined,
    )
  }

  return readFileInRangeStreaming(
    filePath,
    offset,
    maxLines,
    maxBytes,
    truncateOnByteLimit,
    stats.isFile() ? stats.size : 0,
    signal,
  )
}

// ---------------------------------------------------------------------------
// Fast path — readFile + in-memory split
// ---------------------------------------------------------------------------

function readFileInRangeFast(
  raw: string,
  mtimeMs: number,
  offset: number,
  maxLines: number | undefined,
  truncateAtBytes: number | undefined,
): ReadFileRangeResult {
  const endLine = maxLines !== undefined ? offset + maxLines : Infinity

  // Strip BOM.
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw

  // Split lines, strip \r, select range.
  const selectedLines: string[] = []
  let lineIndex = 0
  let startPos = 0
  let newlinePos: number
  let selectedBytes = 0
  let truncatedByBytes = false

  function tryPush(line: string): boolean {
    if (truncateAtBytes !== undefined) {
      const sep = selectedLines.length > 0 ? 1 : 0
      const nextBytes = selectedBytes + sep + Buffer.byteLength(line)
      if (nextBytes > truncateAtBytes) {
        truncatedByBytes = true
        return false
      }
      selectedBytes = nextBytes
    }
    selectedLines.push(line)
    return true
  }

  while ((newlinePos = text.indexOf('\n', startPos)) !== -1) {
    if (lineIndex >= offset && lineIndex < endLine && !truncatedByBytes) {
      let line = text.slice(startPos, newlinePos)
      if (line.endsWith('\r')) {
        line = line.slice(0, -1)
      }
      tryPush(line)
    }
    lineIndex++
    startPos = newlinePos + 1
  }

  // Final fragment (no trailing newline).
  if (lineIndex >= offset && lineIndex < endLine && !truncatedByBytes) {
    let line = text.slice(startPos)
    if (line.endsWith('\r')) {
      line = line.slice(0, -1)
    }
    tryPush(line)
  }
  lineIndex++

  const rawContent = selectedLines.join('\n')
  const content =
    selectedLines.length === 1 ? decoupleSlicedString(rawContent) : rawContent
  return {
    content,
    lineCount: selectedLines.length,
    totalLines: lineIndex,
    totalBytes: Buffer.byteLength(text, 'utf8'),
    readBytes: Buffer.byteLength(content, 'utf8'),
    mtimeMs,
    ...(truncatedByBytes ? { truncatedByBytes: true } : {}),
  }
}

// ---------------------------------------------------------------------------
// Streaming path — createReadStream + event handlers
// ---------------------------------------------------------------------------

type StreamState = {
  stream: Readable
  offset: number
  endLine: number
  maxBytes: number | undefined
  sizeOnDisk: number
  truncateOnByteLimit: boolean
  resolve: (value: ReadFileRangeResult) => void
  totalBytesRead: number
  selectedBytes: number
  truncatedByBytes: boolean
  currentLineIndex: number
  selectedLines: string[]
  partial: string
  isFirstChunk: boolean
  resolveMtime: (ms: number) => void
  mtimeReady: Promise<number>
}

function streamOnOpen(this: StreamState, fd: number): void {
  fstat(fd, (err, stats) => {
    this.resolveMtime(err ? 0 : stats.mtimeMs)
  })
}

function streamOnData(this: StreamState, chunk: string): void {
  if (this.isFirstChunk) {
    this.isFirstChunk = false
    if (chunk.charCodeAt(0) === 0xfeff) {
      chunk = chunk.slice(1)
    }
  }

  this.totalBytesRead += Buffer.byteLength(chunk)
  if (
    !this.truncateOnByteLimit &&
    this.maxBytes !== undefined &&
    this.totalBytesRead > this.maxBytes
  ) {
    this.stream.destroy(
      new FileTooLargeError(
        Math.max(this.sizeOnDisk, this.totalBytesRead),
        this.maxBytes,
      ),
    )
    return
  }

  const data = this.partial.length > 0 ? this.partial + chunk : chunk
  this.partial = ''

  let startPos = 0
  let newlinePos: number
  while ((newlinePos = data.indexOf('\n', startPos)) !== -1) {
    if (
      this.currentLineIndex >= this.offset &&
      this.currentLineIndex < this.endLine
    ) {
      let line = data.slice(startPos, newlinePos)
      if (line.endsWith('\r')) {
        line = line.slice(0, -1)
      }
      if (this.truncateOnByteLimit && this.maxBytes !== undefined) {
        const sep = this.selectedLines.length > 0 ? 1 : 0
        const nextBytes = this.selectedBytes + sep + Buffer.byteLength(line)
        if (nextBytes > this.maxBytes) {
          // Cap hit — collapse the selection range so nothing more is
          // accumulated.  Stream continues (to count totalLines).
          this.truncatedByBytes = true
          this.endLine = this.currentLineIndex
        } else {
          this.selectedBytes = nextBytes
          this.selectedLines.push(line)
        }
      } else {
        this.selectedLines.push(line)
      }
    }
    this.currentLineIndex++
    startPos = newlinePos + 1
  }

  // Only keep the trailing fragment when inside the selected range.
  // Outside the range we just count newlines — discarding prevents
  // unbounded memory growth on huge single-line files.
  if (startPos < data.length) {
    if (
      this.currentLineIndex >= this.offset &&
      this.currentLineIndex < this.endLine
    ) {
      const fragment = data.slice(startPos)
      // In truncate mode, `partial` can grow unboundedly if the selected
      // range contains a huge single line (no newline across many chunks).
      // Once the fragment alone would overflow the remaining budget, we know
      // the completed line can never fit — set truncated, collapse the
      // selection range, and discard the fragment to stop accumulation.
      if (this.truncateOnByteLimit && this.maxBytes !== undefined) {
        const sep = this.selectedLines.length > 0 ? 1 : 0
        const fragBytes = this.selectedBytes + sep + Buffer.byteLength(fragment)
        if (fragBytes > this.maxBytes) {
          this.truncatedByBytes = true
          this.endLine = this.currentLineIndex
          return
        }
      }
      this.partial = fragment
    }
  }
}

function streamOnEnd(this: StreamState): void {
  let line = this.partial
  if (line.endsWith('\r')) {
    line = line.slice(0, -1)
  }
  if (
    this.currentLineIndex >= this.offset &&
    this.currentLineIndex < this.endLine
  ) {
    if (this.truncateOnByteLimit && this.maxBytes !== undefined) {
      const sep = this.selectedLines.length > 0 ? 1 : 0
      const nextBytes = this.selectedBytes + sep + Buffer.byteLength(line)
      if (nextBytes > this.maxBytes) {
        this.truncatedByBytes = true
      } else {
        this.selectedLines.push(line)
      }
    } else {
      this.selectedLines.push(line)
    }
  }
  this.currentLineIndex++

  const rawContent = this.selectedLines.join('\n')
  const content =
    this.selectedLines.length === 1
      ? decoupleSlicedString(rawContent)
      : rawContent
  const truncated = this.truncatedByBytes
  this.mtimeReady.then(mtimeMs => {
    this.resolve({
      content,
      lineCount: this.selectedLines.length,
      totalLines: this.currentLineIndex,
      totalBytes: this.totalBytesRead,
      readBytes: Buffer.byteLength(content, 'utf8'),
      mtimeMs,
      ...(truncated ? { truncatedByBytes: true } : {}),
    })
  })
}

function readFileInRangeFromStream(
  stream: Readable,
  mtimeMs: number,
  offset: number,
  maxLines: number | undefined,
  maxBytes: number | undefined,
  truncateOnByteLimit: boolean,
  sizeOnDisk: number,
): Promise<ReadFileRangeResult> {
  return new Promise((resolve, reject) => {
    const state: StreamState = {
      stream,
      offset,
      endLine: maxLines !== undefined ? offset + maxLines : Infinity,
      maxBytes,
      sizeOnDisk,
      truncateOnByteLimit,
      resolve,
      totalBytesRead: 0,
      selectedBytes: 0,
      truncatedByBytes: false,
      currentLineIndex: 0,
      selectedLines: [],
      partial: '',
      isFirstChunk: true,
      resolveMtime: () => {},
      mtimeReady: Promise.resolve(mtimeMs),
    }

    state.stream.on('data', streamOnData.bind(state))
    state.stream.once('end', streamOnEnd.bind(state))
    state.stream.once('error', reject)
  })
}

function readFileInRangeStreaming(
  filePath: string,
  offset: number,
  maxLines: number | undefined,
  maxBytes: number | undefined,
  truncateOnByteLimit: boolean,
  sizeOnDisk: number,
  signal?: AbortSignal,
): Promise<ReadFileRangeResult> {
  return new Promise((resolve, reject) => {
    const state: StreamState = {
      stream: createReadStream(filePath, {
        encoding: 'utf8',
        highWaterMark: 512 * 1024,
        ...(signal ? { signal } : undefined),
      }),
      offset,
      endLine: maxLines !== undefined ? offset + maxLines : Infinity,
      maxBytes,
      sizeOnDisk,
      truncateOnByteLimit,
      resolve,
      totalBytesRead: 0,
      selectedBytes: 0,
      truncatedByBytes: false,
      currentLineIndex: 0,
      selectedLines: [],
      partial: '',
      isFirstChunk: true,
      resolveMtime: () => {},
      mtimeReady: null as unknown as Promise<number>,
    }
    state.mtimeReady = new Promise<number>(r => {
      state.resolveMtime = r
    })

    state.stream.once('open', streamOnOpen.bind(state))
    state.stream.on('data', streamOnData.bind(state))
    state.stream.once('end', streamOnEnd.bind(state))
    state.stream.once('error', reject)
  })
}

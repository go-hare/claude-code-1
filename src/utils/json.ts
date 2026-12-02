import { open, readFile, stat } from 'fs/promises'
import {
  applyEdits,
  modify,
  parse as parseJsonc,
} from 'jsonc-parser/lib/esm/main.js'
import { stripBOM } from './jsonRead.js'
import { logError } from './log.js'
import { memoizeWithLRU } from './memoize.js'
import { jsonStringify } from './slowOperations.js'

type CachedParse = { ok: true; value: unknown } | { ok: false }

// Memoized inner parse. Uses a discriminated-union wrapper because:
// 1. memoizeWithLRU requires NonNullable<unknown>, but JSON.parse can return
//    null (e.g. JSON.parse("null")).
// 2. Invalid JSON must also be cached — otherwise repeated calls with the same
//    bad string re-parse and re-log every time (behavioral regression vs the
//    old lodash memoize which wrapped the entire try/catch).
// Bounded to 50 entries to prevent unbounded memory growth — previously this
// used lodash memoize which cached every unique JSON string forever (settings,
// .mcp.json, notebooks, tool results), causing a significant memory leak.
// Note: shouldLogError is intentionally excluded from the cache key (matching
// lodash memoize default resolver = first arg only).
// Skip caching above this size — the LRU stores the full string as the key,
// so a 200KB config file would pin ~10MB in #keyList across 50 slots. Large
// inputs like ~/.claude.json also change between reads (numStartups bumps on
// every CC startup), so the cache never hits anyway.
const PARSE_CACHE_MAX_KEY_BYTES = 8 * 1024

function parseJSONUncached(json: string, shouldLogError: boolean): CachedParse {
  try {
    return { ok: true, value: JSON.parse(stripBOM(json)) }
  } catch (e) {
    if (shouldLogError) {
      logError(e)
    }
    return { ok: false }
  }
}

/**
 * densable eee — strip one outer markdown fence from model text before JSON.parse.
 * Leading ```lang (optional) and trailing ``` only; does not search mid-string.
 * Used by memdir / buddy / side-query consumers that must tolerate fenced output.
 */
export function stripMarkdownJsonFence(text: string): string {
  return text
    .trim()
    .replace(/^```[a-zA-Z]*\s*/, '')
    .replace(/\s*```$/, '')
    .trim()
}

const parseJSONCached = memoizeWithLRU(parseJSONUncached, json => json, 50)

// Important: memoized for performance (LRU-bounded to 50 entries, small inputs only).
export const safeParseJSON = Object.assign(
  function safeParseJSON(
    json: string | null | undefined,
    shouldLogError: boolean = true,
  ): unknown {
    if (!json) return null
    const result =
      json.length > PARSE_CACHE_MAX_KEY_BYTES
        ? parseJSONUncached(json, shouldLogError)
        : parseJSONCached(json, shouldLogError)
    return result.ok ? result.value : null
  },
  { cache: parseJSONCached.cache },
)

/**
 * Safely parse JSON with comments (jsonc).
 * This is useful for VS Code configuration files like keybindings.json
 * which support comments and other jsonc features.
 */
export function safeParseJSONC(json: string | null | undefined): unknown {
  if (!json) {
    return null
  }
  try {
    // Strip BOM before parsing - PowerShell 5.x adds BOM to UTF-8 files
    return parseJsonc(stripBOM(json))
  } catch (e) {
    logError(e)
    return null
  }
}

/**
 * Modify a jsonc string by adding a new item to an array, preserving comments and formatting.
 * @param content The jsonc string to modify
 * @param newItem The new item to add to the array
 * @returns The modified jsonc string
 */
/**
 * Bun.JSONL.parseChunk if available, false otherwise.
 * Supports both strings and Buffers, minimizing memory usage and copies.
 * Also handles BOM stripping internally.
 */
type BunJSONLParseChunk = (
  data: string | Buffer,
  start?: number,
  end?: number,
) => { values: unknown[]; error: null | Error; read: number; done: boolean }

const bunJSONLParse: BunJSONLParseChunk | false = (() => {
  if (typeof Bun === 'undefined') return false
  const b = Bun as Record<string, unknown>
  const jsonl = b.JSONL as Record<string, unknown> | undefined
  if (!jsonl?.parseChunk) return false
  return jsonl.parseChunk as BunJSONLParseChunk
})()

function isAsciiBuffer(buf: Buffer): boolean {
  const b = Buffer as unknown as { isAscii?: (input: Uint8Array) => boolean }
  if (typeof b.isAscii === 'function') {
    return b.isAscii(buf)
  }
  for (let i = 0; i < buf.length; i++) {
    if (buf[i]! >= 0x80) return false
  }
  return true
}

function isUtf8Buffer(buf: Buffer): boolean {
  const b = Buffer as unknown as { isUtf8?: (input: Uint8Array) => boolean }
  if (typeof b.isUtf8 === 'function') {
    return b.isUtf8(buf)
  }
  return true
}

/**
 * Gold 334 `M` (`chunk-1gy7tq37.js`): line-by-line / exponentially-widening
 * Buffer chunk recovery for `Bun.JSONL.parseChunk` without O(N^2) concat.
 */
function parseJSONLBunBufferChunked<T>(
  data: Buffer,
  parse: BunJSONLParseChunk,
  out: T[],
  startOffset: number,
  stopAt: number = data.length,
): number {
  const len = data.length
  let offset = startOffset
  let span = 0
  while (offset < stopAt) {
    const nl = data.indexOf(0x0a, offset + span)
    const end = nl === -1 ? len : nl + 1
    const res = parse(data, offset, end)
    for (const v of res.values) {
      out.push(v as T)
    }
    if (res.done) {
      offset = end
      span = 0
    } else if (res.error || res.values.length > 0) {
      const slice = data.subarray(offset, end)
      const utf8Slice = (
        isUtf8Buffer(slice) ? slice : Buffer.from(slice.toString('utf8'))
      ).subarray(0, Math.max(0, res.read - offset))
      let lfPos = -1
      do {
        offset = data.indexOf(0x0a, offset) + 1 || len
        lfPos = utf8Slice.indexOf(0x0a, lfPos + 1)
      } while (lfPos !== -1)
      span = 0
    } else if (end === len) {
      return len
    } else {
      span = 2 * (end - offset)
    }
  }
  return offset
}

/**
 * Gold 334 `ve` (#25, `chunk-1gy7tq37.js`): pushes recovered values in-place
 * instead of O(N^2) `values = values.concat(...)` when a transcript holds many
 * damaged lines.
 */
function parseJSONLBun<T>(data: string | Buffer): T[] {
  const parse = bunJSONLParse as BunJSONLParseChunk
  if (typeof data !== 'string' && !isAsciiBuffer(data)) {
    const out: T[] = []
    parseJSONLBunBufferChunked(data, parse, out, 0)
    return out
  }
  const len = data.length
  const result = parse(data)
  if (!result.error || result.done || result.read >= len) {
    return result.values as T[]
  }
  // Had an error mid-stream — collect what we got and keep going
  const values = result.values as T[]
  if (typeof data !== 'string') {
    const nextOffset = data.indexOf(0x0a, result.read) + 1 || len
    parseJSONLBunBufferChunked(data, parse, values, nextOffset)
    return values
  }
  let offset = result.read
  while (offset < len) {
    const newlineIndex = data.indexOf('\n', offset)
    if (newlineIndex === -1) break
    offset = newlineIndex + 1
    const next = parse(data, offset)
    for (const v of next.values) {
      values.push(v as T)
    }
    if (!next.error || next.done || next.read >= len) break
    offset = next.read
  }
  return values
}

function parseJSONLBuffer<T>(buf: Buffer): T[] {
  const bufLen = buf.length
  let start = 0

  // Strip UTF-8 BOM (EF BB BF)
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    start = 3
  }

  const results: T[] = []
  while (start < bufLen) {
    let end = buf.indexOf(0x0a, start)
    if (end === -1) end = bufLen

    const line = buf.toString('utf8', start, end).trim()
    start = end + 1
    if (!line) continue
    try {
      results.push(JSON.parse(line) as T)
    } catch {
      // Skip malformed lines
    }
  }
  return results
}

function parseJSONLString<T>(data: string): T[] {
  const stripped = stripBOM(data)
  const len = stripped.length
  let start = 0

  const results: T[] = []
  while (start < len) {
    let end = stripped.indexOf('\n', start)
    if (end === -1) end = len

    const line = stripped.substring(start, end).trim()
    start = end + 1
    if (!line) continue
    try {
      results.push(JSON.parse(line) as T)
    } catch {
      // Skip malformed lines
    }
  }
  return results
}

/**
 * Parses JSONL data from a string or Buffer, skipping malformed lines.
 * Uses Bun.JSONL.parseChunk when available for better performance,
 * falls back to indexOf-based scanning otherwise.
 */
export function parseJSONL<T>(data: string | Buffer): T[] {
  if (bunJSONLParse) {
    return parseJSONLBun<T>(data)
  }
  if (typeof data === 'string') {
    return parseJSONLString<T>(data)
  }
  return parseJSONLBuffer<T>(data)
}

const MAX_JSONL_READ_BYTES = 100 * 1024 * 1024

async function readJSONLFileRawBuffer(filePath: string): Promise<Buffer> {
  const { size } = await stat(filePath)
  if (size <= MAX_JSONL_READ_BYTES) {
    return readFile(filePath)
  }
  await using fd = await open(filePath, 'r')
  const buf = Buffer.allocUnsafe(MAX_JSONL_READ_BYTES)
  let totalRead = 0
  const fileOffset = size - MAX_JSONL_READ_BYTES
  while (totalRead < MAX_JSONL_READ_BYTES) {
    const { bytesRead } = await fd.read(
      buf,
      totalRead,
      MAX_JSONL_READ_BYTES - totalRead,
      fileOffset + totalRead,
    )
    if (bytesRead === 0) break
    totalRead += bytesRead
  }
  // Skip the first partial line
  const newlineIndex = buf.indexOf(0x0a)
  if (newlineIndex !== -1 && newlineIndex < totalRead - 1) {
    return buf.subarray(newlineIndex + 1, totalRead)
  }
  return buf.subarray(0, totalRead)
}

/**
 * Reads and parses a JSONL file, reading at most the last 100 MB.
 * For files larger than 100 MB, reads the tail and skips the first partial line.
 *
 * 100 MB is more than sufficient since the longest context window we support
 * is ~2M tokens, which is well under 100 MB of JSONL.
 */
export async function readJSONLFile<T>(filePath: string): Promise<T[]> {
  return parseJSONL<T>(await readJSONLFileRawBuffer(filePath))
}

/**
 * Gold 334 `Sjd` (#27): reads and parses a large JSONL file incrementally,
 * invoking `maybeYield()` between chunks so the event loop remains responsive
 * to keystrokes while `/stats` reads large session transcripts.
 */
export async function readJSONLFileYielding<T>(
  filePath: string,
  maybeYield: () => Promise<void>,
): Promise<T[]> {
  const buf = await readJSONLFileRawBuffer(filePath)
  const bufLen = buf.length
  let start = 0
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    start = 3
  }
  const results: T[] = []
  const CHUNK_BYTES = 262_144
  while (start < bufLen) {
    const chunkEnd = Math.min(bufLen, start + CHUNK_BYTES)
    let lineEnd = buf.indexOf(0x0a, chunkEnd)
    if (lineEnd === -1) lineEnd = bufLen
    else lineEnd += 1
    const slice = buf.subarray(start, lineEnd)
    const parsed = parseJSONL<T>(slice)
    for (const item of parsed) {
      results.push(item)
    }
    start = lineEnd
    await maybeYield()
  }
  return results
}

export function addItemToJSONCArray(content: string, newItem: unknown): string {
  try {
    // If the content is empty or whitespace, create a new JSON file
    if (!content || content.trim() === '') {
      return jsonStringify([newItem], null, 4)
    }

    // Strip BOM before parsing - PowerShell 5.x adds BOM to UTF-8 files
    const cleanContent = stripBOM(content)

    // Parse the content to check if it's valid JSON
    const parsedContent = parseJsonc(cleanContent)

    // If the parsed content is a valid array, modify it
    if (Array.isArray(parsedContent)) {
      // Get the length of the array
      const arrayLength = parsedContent.length

      // Determine if we are dealing with an empty array
      const isEmpty = arrayLength === 0

      // If it's an empty array we want to add at index 0, otherwise append to the end
      const insertPath = isEmpty ? [0] : [arrayLength]

      // Generate edits - we're using isArrayInsertion to add a new item without overwriting existing ones
      const edits = modify(cleanContent, insertPath, newItem, {
        formattingOptions: { insertSpaces: true, tabSize: 4 },
        isArrayInsertion: true,
      })

      // If edits could not be generated, fall back to manual JSON string manipulation
      if (!edits || edits.length === 0) {
        const copy = [...parsedContent, newItem]
        return jsonStringify(copy, null, 4)
      }

      // Apply the edits to preserve comments (use cleanContent without BOM)
      return applyEdits(cleanContent, edits)
    }
    // If it's not an array at all, create a new array with the item
    else {
      // If the content exists but is not an array, we'll replace it completely
      return jsonStringify([newItem], null, 4)
    }
  } catch (e) {
    // If parsing fails for any reason, log the error and fallback to creating a new JSON array
    logError(e)
    return jsonStringify([newItem], null, 4)
  }
}

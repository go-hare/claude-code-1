/**
 * Portable session storage utilities.
 *
 * Pure Node.js — no internal dependencies on logging, experiments, or feature
 * flags. Shared between the CLI (src/utils/sessionStorage.ts) and the VS Code
 * extension (packages/claude-vscode/src/common-host/sessionStorage.ts).
 */

import { createHash, type UUID } from 'crypto'
import { type Dirent, lstatSync, mkdirSync } from 'fs'
import { open as fsOpen, lstat, mkdir, readdir, realpath } from 'fs/promises'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  win32,
} from 'path'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { getWorktreePathsPortable } from './getWorktreePathsPortable.js'
import { djb2Hash } from './hash.js'

/** Size of the head/tail buffer for lite metadata reads. */
export const LITE_READ_BUF_SIZE = 65536

// ---------------------------------------------------------------------------
// UUID validation
// ---------------------------------------------------------------------------

const uuidRegex =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function validateUuid(maybeUuid: unknown): UUID | null {
  if (typeof maybeUuid !== 'string') return null
  return uuidRegex.test(maybeUuid) ? (maybeUuid as UUID) : null
}

/**
 * Safe single-segment session identifier for filesystem paths (`${sessionId}.jsonl`).
 * Accepts UUIDs and single-segment `[A-Za-z0-9][A-Za-z0-9_-]{0,127}` IDs; strictly
 * rejects empty strings, path separators (`/`, `\`), `.` / `..`, NUL, control
 * characters, leading hyphens, and Windows reserved device names.
 */
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
/** densable `ofy` — Windows reserved device names. */
const WIN_RESERVED_PROJECT_DIR_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i

export function isSafeSessionId(sessionId: unknown): sessionId is string {
  if (typeof sessionId !== 'string') return false
  if (!SAFE_SESSION_ID_RE.test(sessionId)) return false
  if (WIN_RESERVED_PROJECT_DIR_RE.test(sessionId)) return false
  return true
}

/**
 * Returns true when `candidatePath` resolves strictly inside `baseDir` after
 * canonicalizing symlinks and NFC normalization.
 */
export async function isPathWithinDir(
  candidatePath: string,
  baseDir: string,
): Promise<boolean> {
  try {
    const [canonBase, canonTarget] = await Promise.all([
      canonicalizePath(baseDir),
      canonicalizePath(candidatePath),
    ])
    const rel = relative(canonBase, canonTarget)
    return (
      rel !== '' &&
      rel !== '..' &&
      !rel.startsWith(`..${sep}`) &&
      !isAbsolute(rel)
    )
  } catch {
    return false
  }
}

/**
 * Verify that `filePath` is a regular file (not a symlink) named
 * `${sessionId}.jsonl` inside a project directory strictly under
 * `getProjectsDir()`.
 */
export async function isResolvedSessionFileContained(
  filePath: string,
  sessionId: string,
): Promise<boolean> {
  if (!validateUuid(sessionId)) return false
  const expectedName = `${sessionId}.jsonl`
  if (basename(filePath) !== expectedName) return false
  const projectsDir = getProjectsDir()
  const parentDir = dirname(filePath)
  if (!(await isPathWithinDir(parentDir, projectsDir))) return false
  try {
    const ls = await lstat(filePath)
    if (ls.isSymbolicLink() || !ls.isFile()) return false
    const canonTarget = (await realpath(filePath)).normalize('NFC')
    return await isPathWithinDir(canonTarget, parentDir)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// JSON string field extraction — no full parse, works on truncated lines
// ---------------------------------------------------------------------------

/**
 * Unescape a JSON string value extracted as raw text.
 * Only allocates a new string when escape sequences are present.
 */
export function unescapeJsonString(raw: string): string {
  if (!raw.includes('\\')) return raw
  try {
    return JSON.parse(`"${raw}"`)
  } catch {
    return raw
  }
}

/**
 * Extracts a simple JSON string field value from raw text without full parsing.
 * Looks for `"key":"value"` or `"key": "value"` patterns.
 * Returns the first match, or undefined if not found.
 */
export function extractJsonStringField(
  text: string,
  key: string,
): string | undefined {
  const patterns = [`"${key}":"`, `"${key}": "`]
  for (const pattern of patterns) {
    const idx = text.indexOf(pattern)
    if (idx < 0) continue

    const valueStart = idx + pattern.length
    let i = valueStart
    while (i < text.length) {
      if (text[i] === '\\') {
        i += 2
        continue
      }
      if (text[i] === '"') {
        return unescapeJsonString(text.slice(valueStart, i))
      }
      i++
    }
  }
  return undefined
}

/**
 * Like extractJsonStringField but finds the LAST occurrence.
 * Useful for fields that are appended (customTitle, tag, etc.).
 */
export function extractLastJsonStringField(
  text: string,
  key: string,
): string | undefined {
  const patterns = [`"${key}":"`, `"${key}": "`]
  let lastValue: string | undefined
  for (const pattern of patterns) {
    let searchFrom = 0
    while (true) {
      const idx = text.indexOf(pattern, searchFrom)
      if (idx < 0) break

      const valueStart = idx + pattern.length
      let i = valueStart
      while (i < text.length) {
        if (text[i] === '\\') {
          i += 2
          continue
        }
        if (text[i] === '"') {
          lastValue = unescapeJsonString(text.slice(valueStart, i))
          break
        }
        i++
      }
      searchFrom = i + 1
    }
  }
  return lastValue
}

/**
 * densable 2.1.223 #8 `cHt` — last JSONL line with `"type":"<entryType>"` that
 * also carries string field `field`. Walks the chunk backward line-by-line
 * (tail-window safe). Used for `relocated`/`relocatedCwd` after mid-session /cd.
 */
export function extractTypedJsonlField(
  text: string,
  entryType: string,
  field: string,
): string | undefined {
  const typeNeedle = `"type":"${entryType}"`
  const fieldNeedle = `"${field}":`
  let end = text.length
  while (end > 0) {
    const prevNl = text.lastIndexOf('\n', end - 1)
    const line = text.slice(prevNl + 1, end)
    end = prevNl
    if (line.includes(typeNeedle) && line.includes(fieldNeedle)) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          parsed.type === entryType
        ) {
          const v = parsed[field]
          if (typeof v === 'string') return v
        }
      } catch {
        // truncated / non-JSON line — keep scanning
      }
    }
    if (prevNl < 0) break
  }
  return undefined
}

// ---------------------------------------------------------------------------
// First prompt extraction from head chunk
// ---------------------------------------------------------------------------

/**
 * Pattern matching auto-generated or system messages that should be skipped
 * when looking for the first meaningful user prompt. Matches anything that
 * starts with a lowercase XML-like tag (IDE context, hook output, task
 * notifications, channel messages, etc.) or a synthetic interrupt marker.
 */
const SKIP_FIRST_PROMPT_PATTERN =
  /^(?:\s*<[a-z][\w-]*[\s>]|\[Request interrupted by user[^\]]*\])/

const COMMAND_NAME_RE = /<command-name>(.*?)<\/command-name>/
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/

function extractTruncatedJsonStringField(
  line: string,
  field: string,
  maxLen: number,
): string {
  for (const prefix of [`"${field}":"`, `"${field}": "`]) {
    const idx = line.indexOf(prefix)
    if (idx < 0) continue
    const start = idx + prefix.length
    let pos = start
    let count = 0
    while (pos < line.length && count < maxLen) {
      if (line[pos] === '\\') {
        pos += 2
        count++
        continue
      }
      if (line[pos] === '"') break
      pos++
      count++
    }
    return line
      .slice(start, pos)
      .replaceAll('\\n', ' ')
      .replaceAll('\\t', ' ')
      .trim()
  }
  return ''
}

/**
 * Extracts the first meaningful user prompt from a JSONL head chunk.
 *
 * Skips tool_result messages, isMeta, isCompactSummary, command-name messages,
 * and auto-generated patterns (session hooks, tick, IDE metadata, etc.).
 * Truncates to 200 chars.
 */
export function extractFirstPromptFromHead(head: string): string {
  let start = 0
  let hasProactive = false
  let commandFallback = ''
  let truncatedFallback = ''
  while (start < head.length) {
    const newlineIdx = head.indexOf('\n', start)
    const line =
      newlineIdx >= 0 ? head.slice(start, newlineIdx) : head.slice(start)
    start = newlineIdx >= 0 ? newlineIdx + 1 : head.length

    if (!line.includes('"type":"user"') && !line.includes('"type": "user"'))
      continue
    if (line.includes('"tool_result"')) continue
    if (line.includes('"isMeta":true') || line.includes('"isMeta": true'))
      continue
    if (
      line.includes('"isCompactSummary":true') ||
      line.includes('"isCompactSummary": true')
    )
      continue

    try {
      const entry = JSON.parse(line) as Record<string, unknown>
      if (
        entry.type !== 'user' ||
        entry.isMeta === true ||
        entry.isCompactSummary === true
      ) {
        continue
      }

      const message = entry.message as Record<string, unknown> | undefined
      if (!message) continue

      const content = message.content
      const texts: string[] = []
      if (typeof content === 'string') {
        texts.push(content)
      } else if (Array.isArray(content)) {
        for (const block of content as Record<string, unknown>[]) {
          if (block.type === 'text' && typeof block.text === 'string') {
            texts.push(block.text as string)
          }
        }
      }

      for (const raw of texts) {
        let result = raw.replace(/\n/g, ' ').trim()
        if (!result) continue

        // Skip slash-command messages without args (remember first as fallback);
        // return command + args when present.
        const cmdMatch = COMMAND_NAME_RE.exec(result)
        if (cmdMatch) {
          const cmd = cmdMatch[1]!
          const args = COMMAND_ARGS_RE.exec(result)?.[1]?.trim() || ''
          if (!args) {
            if (!commandFallback) commandFallback = cmd
            continue
          }
          return `${cmd} ${args}`
        }

        // Format bash input with ! prefix before the generic XML skip
        const bashMatch = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(result)
        if (bashMatch) return `! ${bashMatch[1]!.trim()}`

        if (SKIP_FIRST_PROMPT_PATTERN.test(result)) {
          if (result.startsWith('<tick>')) hasProactive = true
          continue
        }

        if (result.length > 200) {
          result = result.slice(0, 200).trim() + '\u2026'
        }
        return result
      }
    } catch {
      if (newlineIdx < 0) {
        const fallback =
          extractTruncatedJsonStringField(line, 'content', 200) ||
          extractTruncatedJsonStringField(line, 'text', 200)
        if (fallback && !SKIP_FIRST_PROMPT_PATTERN.test(fallback)) {
          truncatedFallback = fallback
        }
      }
    }
  }
  if (commandFallback) return commandFallback
  if (hasProactive) return 'Proactive session'
  return truncatedFallback
}

// ---------------------------------------------------------------------------
// File I/O — read head and tail of a file
// ---------------------------------------------------------------------------

/**
 * Reads the first and last LITE_READ_BUF_SIZE bytes of a file.
 *
 * For small files where head covers tail, `tail === head`.
 * Accepts a shared Buffer to avoid per-file allocation overhead.
 * Returns `{ head: '', tail: '' }` on any error.
 */
export async function readHeadAndTail(
  filePath: string,
  fileSize: number,
  buf: Buffer,
): Promise<{ head: string; tail: string }> {
  try {
    const fh = await fsOpen(filePath, 'r')
    try {
      const headResult = await fh.read(buf, 0, LITE_READ_BUF_SIZE, 0)
      if (headResult.bytesRead === 0) return { head: '', tail: '' }

      const head = buf.toString('utf8', 0, headResult.bytesRead)

      const tailOffset = Math.max(0, fileSize - LITE_READ_BUF_SIZE)
      let tail = head
      if (tailOffset > 0) {
        const tailResult = await fh.read(buf, 0, LITE_READ_BUF_SIZE, tailOffset)
        tail = buf.toString('utf8', 0, tailResult.bytesRead)
      }

      return { head, tail }
    } finally {
      await fh.close()
    }
  } catch {
    return { head: '', tail: '' }
  }
}

export type LiteSessionFile = {
  mtime: number
  size: number
  head: string
  tail: string
}

/**
 * Opens a single session file, stats it, and reads head + tail in one fd.
 * Allocates its own buffer — safe for concurrent use with Promise.all.
 * Returns null on any error.
 */
export async function readSessionLite(
  filePath: string,
): Promise<LiteSessionFile | null> {
  try {
    const fh = await fsOpen(filePath, 'r')
    try {
      const stat = await fh.stat()
      const buf = Buffer.allocUnsafe(LITE_READ_BUF_SIZE)
      const headResult = await fh.read(buf, 0, LITE_READ_BUF_SIZE, 0)
      if (headResult.bytesRead === 0) return null

      const head = buf.toString('utf8', 0, headResult.bytesRead)
      const tailOffset = Math.max(0, stat.size - LITE_READ_BUF_SIZE)
      let tail = head
      if (tailOffset > 0) {
        const tailResult = await fh.read(buf, 0, LITE_READ_BUF_SIZE, tailOffset)
        tail = buf.toString('utf8', 0, tailResult.bytesRead)
      }

      return { mtime: stat.mtime.getTime(), size: stat.size, head, tail }
    } finally {
      await fh.close()
    }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Path sanitization
// ---------------------------------------------------------------------------

/**
 * Maximum length for a single filesystem path component (directory or file name).
 * Most filesystems (ext4, APFS, NTFS) limit individual components to 255 bytes.
 * We use 200 to leave room for the hash suffix and separator.
 */
export const MAX_SANITIZED_LENGTH = 200

function simpleHash(str: string): string {
  return Math.abs(djb2Hash(str)).toString(36)
}

/**
 * densable `fJi` — raw path component sanitization without length truncation.
 * Used for content-level project ownership checks (mar compares full fJi forms).
 */
export function sanitizePathRaw(name: string): string {
  return name.replace(/[^a-zA-Z0-9]/g, '-')
}

/**
 * Makes a string safe for use as a directory or file name.
 * Replaces all non-alphanumeric characters with hyphens.
 * This ensures compatibility across all platforms, including Windows
 * where characters like colons are reserved.
 *
 * For deeply nested paths that would exceed filesystem limits (255 bytes),
 * truncates and appends a hash suffix for uniqueness.
 *
 * densable `zE` / `MAX_SANITIZED_LENGTH` (`AX=200`).
 *
 * @param name - The string to make safe (e.g., '/Users/foo/my-project' or 'plugin:name:server')
 * @returns A safe name (e.g., '-Users-foo-my-project' or 'plugin-name-server')
 */
export function sanitizePath(name: string): string {
  const sanitized = sanitizePathRaw(name)
  if (sanitized.length <= MAX_SANITIZED_LENGTH) {
    return sanitized
  }
  // Deterministic cross-runtime hash (djb2 base36) so Bun CLI, Node CLI,
  // and VS Code extension always map long project paths to the exact same
  // directory instead of splitting between Bun.hash (Wyhash) and djb2.
  return `${sanitized.slice(0, MAX_SANITIZED_LENGTH)}-${simpleHash(name)}`
}

/**
 * Legacy pre-upgrade Bun Wyhash directory slug for project paths exceeding
 * `MAX_SANITIZED_LENGTH` chars. Returns `null` when the path is short (no hash
 * suffix) or when `Bun.hash` is unavailable in the current runtime.
 */
export function sanitizePathLegacyWyhash(name: string): string | null {
  const sanitized = sanitizePathRaw(name)
  if (sanitized.length <= MAX_SANITIZED_LENGTH) {
    return null
  }
  const bunHash =
    typeof globalThis.Bun !== 'undefined' &&
    typeof globalThis.Bun.hash === 'function'
      ? globalThis.Bun.hash
      : null
  if (bunHash === null) {
    return null
  }
  return `${sanitized.slice(0, MAX_SANITIZED_LENGTH)}-${bunHash(name).toString(36)}`
}

/**
 * Resolve the project directory name under `projectsDir`, preserving pre-upgrade
 * Bun Wyhash directories for long (>200-char) project paths when the new djb2
 * directory (or `probeSubpath` inside it) does not yet exist on disk.
 * Refuses symlinked project directories or symlinked probe targets.
 */
export function resolveLegacyLongProjectDirNameSync(
  projectsDir: string,
  projectPath: string,
  probeSubpath?: string,
): string {
  const primary = sanitizePath(projectPath)
  const legacy = sanitizePathLegacyWyhash(projectPath)
  if (legacy === null || legacy === primary) {
    return primary
  }
  const primaryDir = join(projectsDir, primary)
  const primaryProbe = probeSubpath
    ? join(primaryDir, probeSubpath)
    : primaryDir
  try {
    const primaryStat = lstatSync(primaryProbe)
    if (!primaryStat.isSymbolicLink()) {
      return primary
    }
  } catch {
    // primary does not exist yet — check legacy Wyhash sibling
  }
  const legacyDir = join(projectsDir, legacy)
  try {
    const legacyDirStat = lstatSync(legacyDir)
    if (legacyDirStat.isSymbolicLink() || !legacyDirStat.isDirectory()) {
      return primary
    }
    if (probeSubpath) {
      const legacyProbeStat = lstatSync(join(legacyDir, probeSubpath))
      if (legacyProbeStat.isSymbolicLink()) {
        return primary
      }
    }
    return legacy
  } catch {
    return primary
  }
}

// ---------------------------------------------------------------------------
// densable 2.1.239 #17 / #18 — resume slug collision + last-message mtime
// ---------------------------------------------------------------------------

/**
 * densable `rtr` — slash-normalize (and optionally fold case) for cwd
 * compare. Not NFC; official `xu` is identity.
 */
export function normalizePathForCwdCompare(
  path: string,
  foldCase: boolean,
): string {
  const normalized = path.replaceAll('\\', '/')
  return foldCase ? normalized.toLowerCase() : normalized
}

const NT_OBJECT_RE = /^[\\/]\?\?[\\/]/
const WSL_UNC_RE = /^[\\/]{2}wsl(\$|\.localhost)[\\/]/i
const DEVICE_NS_RE = /^[\\/]{2}[?.][\\/]/
const OBJECT_MANAGER_RE =
  /^[\\/](GLOBAL\?\?|GLOBALROOT|DosDevices|Device)[\\/]/i

/** densable `Eke` / `Dwe`. */
function isNtObjectNamespaceNormalized(path: string): boolean {
  if (NT_OBJECT_RE.test(path)) return true
  if (!path.includes('??')) return false
  return NT_OBJECT_RE.test(win32.normalize(path))
}

/** densable `Yc`. */
function isUncOrNtObject(path: string): boolean {
  return /^[\\/]{2}/.test(path) || isNtObjectNamespaceNormalized(path)
}

/** densable `hg` — UNC/NT and not WSL. */
function isNetworkUncNotWsl(path: string): boolean {
  return isUncOrNtObject(path) && !WSL_UNC_RE.test(path)
}

/** densable `Hg` / `HMr` — posix `/net/<host>/...` automount. */
function isPosixNetAutomount(path: string): boolean {
  if (!path.startsWith('/')) return false
  const segs: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      segs.pop()
      continue
    }
    segs.push(part)
    if (segs.length === 2 && segs[0]!.toLowerCase() === 'net') return true
  }
  return false
}

/**
 * densable `fxn` — network / device / NT / object-manager cwd that must
 * not go through slug-collision realpath.
 */
export function isUnsafeCwdForSlugCollision(path: string): boolean {
  return (
    isNetworkUncNotWsl(path) ||
    isPosixNetAutomount(path) ||
    DEVICE_NS_RE.test(path) ||
    isNtObjectNamespaceNormalized(path) ||
    OBJECT_MANAGER_RE.test(path)
  )
}

/**
 * densable `iHn` without the `H8s` symlink-ancestor walker (invent-ban).
 * `hg || Hg` only; walker true would skip a collision.
 */
export async function isSlugCollisionCollapsedCwd(
  path: string,
): Promise<boolean> {
  return isNetworkUncNotWsl(path) || isPosixNetAutomount(path)
}

/**
 * densable `QZs` — same sanitizePathRaw slug, different slash-normalized
 * path (`_` / `-` / `.` only).
 */
export function recordedCwdCollidesWithProject(
  recorded: string,
  projectPath: string,
  foldCase: boolean,
): boolean {
  const fold = (s: string): string => (foldCase ? s.toLowerCase() : s)
  if (fold(sanitizePathRaw(recorded)) !== fold(sanitizePathRaw(projectPath))) {
    return false
  }
  return (
    normalizePathForCwdCompare(recorded, foldCase) !==
    normalizePathForCwdCompare(projectPath, foldCase)
  )
}

/** densable `BI` — realpath, else identity (`xu`). */
async function realpathOrIdentity(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return path
  }
}

/**
 * densable `lNr` — QZs, then skip `fxn` / collapsed `n()`, then QZs again
 * on realpath(recorded) vs BI(projectPath).
 */
export async function recordedCwdCollidesWithProjectResolved(
  recorded: string,
  projectPath: string,
  foldCase: boolean,
  isCollapsed: (path: string) => Promise<boolean>,
): Promise<boolean> {
  if (!recordedCwdCollidesWithProject(recorded, projectPath, foldCase)) {
    return false
  }
  if (
    isUnsafeCwdForSlugCollision(recorded) ||
    isUnsafeCwdForSlugCollision(projectPath)
  ) {
    return false
  }
  if ((await isCollapsed(recorded)) || (await isCollapsed(projectPath))) {
    return false
  }
  let resolvedRecorded: string
  try {
    resolvedRecorded = await realpath(recorded)
  } catch {
    return false
  }
  const resolvedProject = await realpathOrIdentity(projectPath)
  return recordedCwdCollidesWithProject(
    resolvedRecorded,
    resolvedProject,
    foldCase,
  )
}

/**
 * densable `cNr` — recorded cwd equals or is under a listed worktree.
 * `ownWorktrees === undefined` → false (official).
 */
export function recordedCwdIsWithinOwnWorktrees(
  recorded: string,
  ownWorktrees: string[] | undefined,
  foldCase: boolean,
): boolean {
  if (ownWorktrees === undefined) return false
  const n = normalizePathForCwdCompare(recorded, foldCase)
  return ownWorktrees.some(o => {
    const i = normalizePathForCwdCompare(o, foldCase)
    return n === i || n.startsWith(i.endsWith('/') ? i : `${i}/`)
  })
}

/** densable `tmt` — slug collision always folds case. */
export function slugCollisionGuardFoldsCase(): boolean {
  return true
}

/**
 * densable `Llh` — last user/assistant `timestamp` in a JSONL tail,
 * walking lines backward. Progress / other types do not count.
 */
export function lastMessageAtMsFromTail(tail: string): number | undefined {
  let t = tail.length
  while (t > 0) {
    const r = tail.lastIndexOf('\n', t - 1)
    const n = tail.slice(r + 1, t)
    t = r
    if (
      n.includes('"timestamp":') &&
      (n.includes('"type":"user"') || n.includes('"type":"assistant"'))
    ) {
      try {
        const o = JSON.parse(n) as {
          type?: unknown
          timestamp?: unknown
        }
        if (
          (o.type === 'user' || o.type === 'assistant') &&
          typeof o.timestamp === 'string'
        ) {
          const i = Date.parse(o.timestamp)
          if (!Number.isNaN(i)) return i
        }
      } catch {
        // skip malformed line
      }
    }
    if (r < 0) break
  }
}

// ---------------------------------------------------------------------------
// Project directory discovery (shared by listSessions & getSessionMessages)
// ---------------------------------------------------------------------------

export function getProjectsDir(): string {
  return join(getClaudeConfigHomeDir(), 'projects')
}

/** densable `nfy` — safe short project-dir override chars. */
const PROJECT_DIR_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/

/**
 * densable `bws` — validate `CLAUDE_CODE_PROJECT_DIR_NAME` override.
 * Empty / invalid / Windows-reserved → undefined (fall through to sanitizePath).
 */
export function sanitizeProjectDirNameOverride(
  name: string | undefined | null,
): string | undefined {
  if (
    !name ||
    !PROJECT_DIR_NAME_RE.test(name) ||
    WIN_RESERVED_PROJECT_DIR_RE.test(name)
  ) {
    return undefined
  }
  return name
}

/**
 * densable `k6c` / `XLe` gate: only honor PROJECT_DIR_NAME when
 * `CLAUDE_CONFIG_DIR` is set (hosts that already isolate config per session).
 */
export function getProjectDirNameOverride(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!env.CLAUDE_CONFIG_DIR) return undefined
  return sanitizeProjectDirNameOverride(env.CLAUDE_CODE_PROJECT_DIR_NAME)
}

/** densable `ify` — memoize key for project-dir override. */
export function projectDirNameOverrideCacheKey(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${env.CLAUDE_CONFIG_DIR ?? ''}\0${env.CLAUDE_CODE_PROJECT_DIR_NAME ?? ''}`
}

/**
 * Official 2.1.339 (#16): Real filesystem `ENAMETOOLONG` 143-byte project
 * directory fallback for encrypted Linux home directories (eCryptfs/fscrypt).
 * Pure Node.js (`crypto` only) — safe for portable ESM/Node consumers.
 */
export const ECRYPTFS_MAX_FILENAME_BYTES = 143

export function shortenProjectDirForEncryptedHome(
  sanitizedName: string,
  maxBytes: number = ECRYPTFS_MAX_FILENAME_BYTES,
): string {
  if (Buffer.byteLength(sanitizedName, 'utf8') <= maxBytes) {
    return sanitizedName
  }
  const hash = createHash('sha256')
    .update(sanitizedName)
    .digest('hex')
    .slice(0, 12)
  const suffix = `-${hash}`
  const budget = Math.max(1, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let prefix = sanitizedName
  while (Buffer.byteLength(prefix, 'utf8') > budget && prefix.length > 0) {
    prefix = prefix.slice(0, -1)
  }
  return `${prefix}${suffix}`
}

export function getProjectDirCandidateNamesForLookup(
  sanitizedName: string,
): string[] {
  const shortened = shortenProjectDirForEncryptedHome(sanitizedName)
  return shortened === sanitizedName
    ? [sanitizedName]
    : [sanitizedName, shortened]
}

const encryptedHomeDirFallbacks = new Map<string, string>()

export function isNameTooLongError(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: unknown }).code === 'ENAMETOOLONG'
  )
}

export function getShortenedProjectDirNameForEncryptedHome(
  sanitizedName: string,
): string {
  return shortenProjectDirForEncryptedHome(sanitizedName)
}

export function getProjectDirCandidateNames(sanitizedName: string): string[] {
  return getProjectDirCandidateNamesForLookup(sanitizedName)
}

export function shortenProjectDirPathOnENAMETOOLONG(
  dirPath: string,
): string | null {
  const projectsRoot = getProjectsDir()
  const rel = relative(projectsRoot, dirPath)
  const isUnderProjects =
    rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
  if (isUnderProjects) {
    const segments = rel.split(/[\\/]+/).filter(Boolean)
    let changed = false
    const nextSegments = segments.map((seg, idx) => {
      const shortened = shortenProjectDirForEncryptedHome(seg)
      if (shortened !== seg) {
        changed = true
        if (idx === 0) {
          encryptedHomeDirFallbacks.set(seg, shortened)
        }
      }
      return shortened
    })
    if (!changed) return null
    return join(projectsRoot, ...nextSegments)
  }

  // Fallback for paths outside getProjectsDir() (e.g. custom/test temp dirs):
  // shorten any path segment exceeding ECRYPTFS_MAX_FILENAME_BYTES.
  const normalized = resolve(dirPath)
  const rootPrefix = normalized.startsWith(sep)
    ? sep
    : /^[A-Za-z]:[\\/]/.test(normalized)
      ? normalized.slice(0, 3)
      : ''
  const tail = rootPrefix ? normalized.slice(rootPrefix.length) : normalized
  const segments = tail.split(/[\\/]+/).filter(Boolean)
  let changed = false
  const nextSegments = segments.map(seg => {
    const shortened = shortenProjectDirForEncryptedHome(seg)
    if (shortened !== seg) {
      changed = true
      encryptedHomeDirFallbacks.set(seg, shortened)
    }
    return shortened
  })
  if (!changed) return null
  return rootPrefix ? join(rootPrefix, ...nextSegments) : join(...nextSegments)
}

export function ensureProjectDirSync(
  dirPath: string,
  opts: { recursive?: boolean; mode?: number } = {
    recursive: true,
    mode: 0o700,
  },
  mkdirFn: (
    path: string,
    options?: { recursive?: boolean; mode?: number },
  ) => unknown = mkdirSync,
): string {
  try {
    mkdirFn(dirPath, opts)
    return dirPath
  } catch (err) {
    if (!isNameTooLongError(err)) throw err
    const fallbackDir = shortenProjectDirPathOnENAMETOOLONG(dirPath)
    if (!fallbackDir) throw err
    mkdirFn(fallbackDir, opts)
    return fallbackDir
  }
}

export async function ensureProjectDirAsync(
  dirPath: string,
  opts: { recursive?: boolean; mode?: number } = {
    recursive: true,
    mode: 0o700,
  },
  mkdirFn: (
    path: string,
    options?: { recursive?: boolean; mode?: number },
  ) => Promise<unknown> = mkdir,
): Promise<string> {
  try {
    await mkdirFn(dirPath, opts)
    return dirPath
  } catch (err) {
    if (!isNameTooLongError(err)) throw err
    const fallbackDir = shortenProjectDirPathOnENAMETOOLONG(dirPath)
    if (!fallbackDir) throw err
    await mkdirFn(fallbackDir, opts)
    return fallbackDir
  }
}

export function resetEncryptedHomeFallbackForTests(): void {
  encryptedHomeDirFallbacks.clear()
}

export function getProjectDir(projectDir: string): string {
  // densable XLe: (CLAUDE_CONFIG_DIR ? bws(PROJECT_DIR_NAME) : void 0) ?? sanitize
  const override = getProjectDirNameOverride()
  const baseName = override ?? sanitizePath(projectDir)
  const effectiveName = encryptedHomeDirFallbacks.get(baseName) ?? baseName
  return join(getProjectsDir(), effectiveName)
}

/**
 * Resolves a directory path to its canonical form using realpath + NFC
 * normalization. Falls back to NFC-only if realpath fails (e.g., the
 * directory doesn't exist yet). Ensures symlinked paths (e.g.,
 * /tmp → /private/tmp on macOS) resolve to the same project directory.
 */
export async function canonicalizePath(dir: string): Promise<string> {
  try {
    return (await realpath(dir)).normalize('NFC')
  } catch {
    return dir.normalize('NFC')
  }
}

/**
 * densable `mar` / `dirBelongsToProject` — verify a projects/* dir actually
 * contains sessions for `projectPath` by scanning jsonl head/tail for
 * `cwd` or `relocated.relocatedCwd` whose sanitized form matches.
 *
 * Prevents long paths that share the same 200-char sanitized prefix from
 * stealing each other's session directories (densable 2.1.224 #8).
 */
export async function dirBelongsToProject(
  projectDir: string,
  projectPath: string,
  caseInsensitive = false,
): Promise<boolean> {
  const want = sanitizePathRaw(projectPath)
  let dirents: Dirent[]
  try {
    dirents = await readdir(projectDir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const dirent of dirents) {
    if (!dirent.isFile() || !dirent.name.endsWith('.jsonl')) continue
    const lite = await readSessionLite(join(projectDir, dirent.name))
    if (lite === null) continue
    const sessionCwd =
      extractTypedJsonlField(lite.tail, 'relocated', 'relocatedCwd') ??
      extractJsonStringField(lite.head, 'cwd')
    if (sessionCwd === undefined) continue
    const got = sanitizePathRaw(sessionCwd.normalize('NFC'))
    if (caseInsensitive) {
      if (got.toLowerCase() === want.toLowerCase()) return true
    } else if (got === want) {
      return true
    }
  }
  return false
}

/**
 * densable `p$` / `findProjectDirs` — exact project dir plus (for long paths)
 * other dirs sharing the sanitized prefix that pass `dirBelongsToProject`.
 * Short paths never prefix-match (would steal sibling project-foo).
 */
export async function findProjectDirs(projectPath: string): Promise<string[]> {
  const projectsDir = getProjectsDir()
  const exact = getProjectDir(projectPath)
  const found: string[] = []
  const seenExact = new Set<string>()
  const caseInsensitive = process.platform === 'win32'
  const norm = (s: string) => (caseInsensitive ? s.toLowerCase() : s)

  // Official 2.1.339 (#16): probe BOTH the standard sanitized project dir AND
  // its deterministic <=143-byte eCryptfs/encrypted-home shortened sibling.
  const exactCandidates = [exact]
  const override = getProjectDirNameOverride()
  if (!override) {
    for (const candidateName of getProjectDirCandidateNames(
      sanitizePath(projectPath),
    )) {
      const candidatePath = join(projectsDir, candidateName)
      if (!exactCandidates.some(p => norm(p) === norm(candidatePath))) {
        exactCandidates.push(candidatePath)
      }
    }
  }
  for (const candidate of exactCandidates) {
    try {
      const candidateStat = await lstat(candidate)
      if (
        !candidateStat.isSymbolicLink() &&
        candidateStat.isDirectory() &&
        (await isPathWithinDir(candidate, projectsDir))
      ) {
        await readdir(candidate)
        found.push(candidate)
        seenExact.add(norm(candidate))
      }
    } catch {
      // candidate may be absent or ENAMETOOLONG on encrypted home
    }
  }

  const sanitized = sanitizePath(projectPath)
  if (sanitized.length <= MAX_SANITIZED_LENGTH) {
    return found
  }

  const prefix = norm(sanitized.slice(0, MAX_SANITIZED_LENGTH) + '-')

  try {
    const dirents = await readdir(projectsDir, { withFileTypes: true })
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue
      if (!norm(dirent.name).startsWith(prefix)) continue
      const candidate = join(projectsDir, dirent.name)
      if (seenExact.has(norm(candidate))) continue
      if (await dirBelongsToProject(candidate, projectPath, caseInsensitive)) {
        found.push(candidate)
      }
    }
  } catch {
    // projects dir missing — return whatever exact we had
  }
  return found
}

/**
 * densable `TJi` — first of `findProjectDirs`.
 * Long-path hash mismatch falls back only when a candidate dir's sessions
 * actually belong to this project path (mar), never the first prefix hit.
 */
export async function findProjectDir(
  projectPath: string,
): Promise<string | undefined> {
  return (await findProjectDirs(projectPath))[0]
}

/**
 * Resolve a sessionId to its on-disk JSONL file path.
 *
 * When `dir` is provided: canonicalize it, look in that project's directory
 * (with findProjectDir fallback for Bun/Node hash mismatches), then fall back
 * to sibling git worktrees. `projectPath` in the result is the canonical
 * user-facing directory the file was found under.
 *
 * When `dir` is omitted: scan all project directories under ~/.claude/projects/.
 * `projectPath` is undefined in this case (no meaningful project path to report).
 *
 * Existence is checked by stat (operate-then-catch-ENOENT, no existsSync).
 * Zero-byte files are treated as not-found so callers continue searching past
 * a truncated copy to find a valid one in a sibling directory.
 *
 * `fileSize` is returned so callers (loadSessionBuffer) don't need to re-stat.
 *
 * Shared by getSessionInfoImpl and getSessionMessagesImpl — the caller
 * invokes its own reader (readSessionLite / loadSessionBuffer) on the
 * resolved path.
 */
export async function resolveSessionFilePath(
  sessionId: string,
  dir?: string,
): Promise<
  | { filePath: string; projectPath: string | undefined; fileSize: number }
  | undefined
> {
  if (!validateUuid(sessionId)) return undefined
  const fileName = `${sessionId}.jsonl`
  const projectsDir = getProjectsDir()
  const canonProjectsDir = await canonicalizePath(projectsDir)

  const isStrictlyInside = (parent: string, child: string): boolean => {
    const rel = relative(parent, child)
    return (
      rel !== '' &&
      rel !== '..' &&
      !rel.startsWith(`..${sep}`) &&
      !isAbsolute(rel)
    )
  }

  // densable 2.1.214 #30 / rWe: only regular non-symlink files with size>0
  // contained strictly within a project directory under getProjectsDir().
  const tryFileInProjectDir = async (
    projectDir: string,
    projectPath: string | undefined,
  ): Promise<
    | { filePath: string; projectPath: string | undefined; fileSize: number }
    | undefined
  > => {
    const filePath = join(projectDir, fileName)
    if (relative(resolve(projectDir), resolve(filePath)) !== fileName) {
      return undefined
    }
    try {
      const ls = await lstat(filePath)
      if (ls.isSymbolicLink() || !ls.isFile() || ls.size <= 0) return undefined
      const canonProjectDir = await canonicalizePath(projectDir)
      if (!isStrictlyInside(canonProjectsDir, canonProjectDir)) {
        return undefined
      }
      const canonFile = (await realpath(filePath)).normalize('NFC')
      if (!isStrictlyInside(canonProjectDir, canonFile)) {
        return undefined
      }
      return { filePath, projectPath, fileSize: ls.size }
    } catch {
      // ENOENT/EACCES/EISDIR — keep searching
    }
    return undefined
  }

  if (dir) {
    const canonical = await canonicalizePath(dir)
    // Scan all matching project dirs (exact + verified legacy long-path hash siblings)
    for (const projectDir of await findProjectDirs(canonical)) {
      const hit = await tryFileInProjectDir(projectDir, canonical)
      if (hit) return hit
    }
    // Worktree fallback — sessions may live under a different worktree root
    let worktreePaths: string[]
    try {
      worktreePaths = await getWorktreePathsPortable(canonical)
    } catch {
      worktreePaths = []
    }
    for (const wt of worktreePaths) {
      if (wt === canonical) continue
      for (const wtProjectDir of await findProjectDirs(wt)) {
        const hit = await tryFileInProjectDir(wtProjectDir, wt)
        if (hit) return hit
      }
    }
    return undefined
  }

  // No dir — scan all project directories
  let dirents: Dirent[]
  try {
    dirents = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue
    const hit = await tryFileInProjectDir(
      join(projectsDir, dirent.name),
      undefined,
    )
    if (hit) return hit
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Compact-boundary chunked read (shared by loadTranscriptFile & SDK getSessionMessages)
// ---------------------------------------------------------------------------

/** Chunk size for the forward transcript reader. 1 MB balances I/O calls vs buffer growth. */
const TRANSCRIPT_READ_CHUNK_SIZE = 1024 * 1024

/**
 * File size below which precompact filtering is skipped.
 * Large sessions (>5 MB) almost always have compact boundaries — they got big
 * because of many turns triggering auto-compact.
 */
export const SKIP_PRECOMPACT_THRESHOLD = 5 * 1024 * 1024

/** Marker bytes searched for when locating the boundary. Lazy: allocated on
 * first use, not at module load. Most sessions never resume. */
let _compactBoundaryMarker: Buffer | undefined
function compactBoundaryMarker(): Buffer {
  return (_compactBoundaryMarker ??= Buffer.from('"compact_boundary"'))
}

/**
 * Confirm a byte-matched line is a real compact_boundary (marker can appear
 * inside user content) and check for preservedSegment.
 */
function parseBoundaryLine(
  line: string,
): { hasPreservedSegment: boolean } | null {
  try {
    const parsed = JSON.parse(line) as {
      type?: string
      subtype?: string
      compactMetadata?: {
        preservedSegment?: unknown
        preservedMessages?: unknown
      }
    }
    if (parsed.type !== 'system' || parsed.subtype !== 'compact_boundary') {
      return null
    }
    return {
      hasPreservedSegment: Boolean(
        parsed.compactMetadata?.preservedSegment ||
          parsed.compactMetadata?.preservedMessages,
      ),
    }
  } catch {
    return null
  }
}

/**
 * Single forward chunked read for the --resume load path. Attr-snap lines
 * are skipped at the fd level; compact boundaries truncate in-stream. Peak
 * is the output size, not the file size.
 *
 * The surviving (last) attr-snap is appended at EOF instead of in-place;
 * restoreAttributionStateFromSnapshots only reads [length-1] so position
 * doesn't matter.
 */

type Sink = { buf: Buffer; len: number; cap: number }

function sinkWrite(s: Sink, src: Buffer, start: number, end: number): void {
  const n = end - start
  if (n <= 0) return
  if (s.len + n > s.buf.length) {
    const grown = Buffer.allocUnsafe(
      Math.min(Math.max(s.buf.length * 2, s.len + n), s.cap),
    )
    s.buf.copy(grown, 0, 0, s.len)
    s.buf = grown
  }
  src.copy(s.buf, s.len, start, end)
  s.len += n
}

function hasPrefix(
  src: Buffer,
  prefix: Buffer,
  at: number,
  end: number,
): boolean {
  return (
    end - at >= prefix.length &&
    src.compare(prefix, 0, prefix.length, at, at + prefix.length) === 0
  )
}

const ATTR_SNAP_PREFIX = Buffer.from('{"type":"attribution-snapshot"')
const SYSTEM_TYPE_MARKER = Buffer.from('"type":"system"')
const LF = 0x0a
const LF_BYTE = Buffer.from([LF])

type LoadState = {
  out: Sink
  boundaryStartOffset: number
  hasPreservedSegment: boolean
  lastSnapSrc: Buffer | null // most-recent attr-snap, appended at EOF
  lastSnapLen: number
  lastSnapBuf: Buffer | undefined
  bufFileOff: number // file offset of buf[0]
  carryLen: number
  carryBuf: Buffer | undefined
  straddleSnapCarryLen: number // per-chunk; reset by processStraddle
  straddleSnapTailEnd: number
}

function appendCarry(
  s: LoadState,
  src: Buffer,
  start: number,
  end: number,
): void {
  const n = end - start
  if (n <= 0) return
  const needed = s.carryLen + n
  if (s.carryBuf === undefined || needed > s.carryBuf.length) {
    const nextCap = Math.max(
      needed,
      s.carryBuf ? s.carryBuf.length * 2 : needed,
    )
    const grown = Buffer.allocUnsafe(nextCap)
    if (s.carryBuf && s.carryLen > 0) {
      s.carryBuf.copy(grown, 0, 0, s.carryLen)
    }
    s.carryBuf = grown
  }
  src.copy(s.carryBuf, s.carryLen, start, end)
  s.carryLen = needed
}

function lineContainsMarkerAcrossSeam(
  cb: Buffer,
  carryLen: number,
  chunk: Buffer,
  firstNl: number,
  marker: Buffer,
): boolean {
  if (cb.subarray(0, carryLen).includes(marker)) return true
  if (firstNl > 0 && chunk.subarray(0, firstNl).includes(marker)) return true
  const mLen = marker.length
  if (mLen <= 1 || carryLen === 0 || firstNl === 0) return false
  const leftStart = Math.max(0, carryLen - (mLen - 1))
  const leftLen = carryLen - leftStart
  const rightLen = Math.min(firstNl, mLen - 1)
  if (leftLen + rightLen < mLen) return false
  const seam = Buffer.allocUnsafe(leftLen + rightLen)
  cb.copy(seam, 0, leftStart, carryLen)
  chunk.copy(seam, leftLen, 0, rightLen)
  return seam.includes(marker)
}

// Line spanning the chunk seam.
// Returns -1 when the entire chunk had no LF (appended to carryBuf in O(N) amortized),
// 0 to fall through to small concat, or >0 byte offset into chunk past the straddling LF.
function processStraddle(
  s: LoadState,
  chunk: Buffer,
  bytesRead: number,
  boundaryMarker: Buffer,
): number {
  s.straddleSnapCarryLen = 0
  s.straddleSnapTailEnd = 0
  if (s.carryLen === 0) return 0
  const cb = s.carryBuf!
  const firstNl = chunk.indexOf(LF)
  if (firstNl === -1 || firstNl >= bytesRead) {
    // Whole chunk belongs to the current in-progress line; grow carryBuf
    // exponentially instead of quadratic alloc+copy+rescan per chunk.
    appendCarry(s, chunk, 0, bytesRead)
    return -1
  }
  const tailEnd = firstNl + 1
  if (hasPrefix(cb, ATTR_SNAP_PREFIX, 0, s.carryLen)) {
    s.straddleSnapCarryLen = s.carryLen
    s.straddleSnapTailEnd = tailEnd
    s.lastSnapSrc = null
  } else if (s.carryLen < ATTR_SNAP_PREFIX.length) {
    return 0 // too short to rule out attr-snap
  } else {
    if (
      lineContainsMarkerAcrossSeam(
        cb,
        s.carryLen,
        chunk,
        firstNl,
        boundaryMarker,
      ) &&
      lineContainsMarkerAcrossSeam(
        cb,
        s.carryLen,
        chunk,
        firstNl,
        SYSTEM_TYPE_MARKER,
      )
    ) {
      const hit = parseBoundaryLine(
        cb.toString('utf-8', 0, s.carryLen) +
          chunk.toString('utf-8', 0, firstNl),
      )
      if (hit?.hasPreservedSegment) {
        s.hasPreservedSegment = true
      } else if (hit) {
        s.out.len = 0
        s.boundaryStartOffset = s.bufFileOff
        s.hasPreservedSegment = false
        s.lastSnapSrc = null
      }
    }
    sinkWrite(s.out, cb, 0, s.carryLen)
    sinkWrite(s.out, chunk, 0, tailEnd)
  }
  s.bufFileOff += s.carryLen + tailEnd
  s.carryLen = 0
  return tailEnd
}

// Strip attr-snaps, truncate on boundaries. Kept lines write as runs.
function scanChunkLines(
  s: LoadState,
  buf: Buffer,
  boundaryMarker: Buffer,
): { lastSnapStart: number; lastSnapEnd: number; trailStart: number } {
  let boundaryAt = buf.indexOf(boundaryMarker)
  let runStart = 0
  let lineStart = 0
  let lastSnapStart = -1
  let lastSnapEnd = -1
  let nl = buf.indexOf(LF)
  while (nl !== -1) {
    const lineEnd = nl + 1
    if (boundaryAt !== -1 && boundaryAt < lineStart) {
      boundaryAt = buf.indexOf(boundaryMarker, lineStart)
    }
    if (hasPrefix(buf, ATTR_SNAP_PREFIX, lineStart, lineEnd)) {
      sinkWrite(s.out, buf, runStart, lineStart)
      lastSnapStart = lineStart
      lastSnapEnd = lineEnd
      runStart = lineEnd
    } else if (boundaryAt >= lineStart && boundaryAt < nl) {
      const sysAt = buf.indexOf(SYSTEM_TYPE_MARKER, lineStart)
      if (sysAt >= lineStart && sysAt < nl) {
        const hit = parseBoundaryLine(buf.toString('utf-8', lineStart, nl))
        if (hit?.hasPreservedSegment) {
          s.hasPreservedSegment = true // don't truncate; preserved msgs already in output
        } else if (hit) {
          s.out.len = 0
          s.boundaryStartOffset = s.bufFileOff + lineStart
          s.hasPreservedSegment = false
          s.lastSnapSrc = null
          lastSnapStart = -1
          s.straddleSnapCarryLen = 0
          runStart = lineStart
        }
      }
      boundaryAt = buf.indexOf(
        boundaryMarker,
        boundaryAt + boundaryMarker.length,
      )
    }
    lineStart = lineEnd
    nl = buf.indexOf(LF, lineStart)
  }
  sinkWrite(s.out, buf, runStart, lineStart)
  return { lastSnapStart, lastSnapEnd, trailStart: lineStart }
}

// In-buf snap wins over straddle (later in file). carryBuf still valid here.
function captureSnap(
  s: LoadState,
  buf: Buffer,
  chunk: Buffer,
  lastSnapStart: number,
  lastSnapEnd: number,
): void {
  if (lastSnapStart !== -1) {
    s.lastSnapLen = lastSnapEnd - lastSnapStart
    if (s.lastSnapBuf === undefined || s.lastSnapLen > s.lastSnapBuf.length) {
      s.lastSnapBuf = Buffer.allocUnsafe(s.lastSnapLen)
    }
    buf.copy(s.lastSnapBuf, 0, lastSnapStart, lastSnapEnd)
    s.lastSnapSrc = s.lastSnapBuf
  } else if (s.straddleSnapCarryLen > 0) {
    s.lastSnapLen = s.straddleSnapCarryLen + s.straddleSnapTailEnd
    if (s.lastSnapBuf === undefined || s.lastSnapLen > s.lastSnapBuf.length) {
      s.lastSnapBuf = Buffer.allocUnsafe(s.lastSnapLen)
    }
    s.carryBuf!.copy(s.lastSnapBuf, 0, 0, s.straddleSnapCarryLen)
    chunk.copy(s.lastSnapBuf, s.straddleSnapCarryLen, 0, s.straddleSnapTailEnd)
    s.lastSnapSrc = s.lastSnapBuf
  }
}

function captureCarry(s: LoadState, buf: Buffer, trailStart: number): void {
  s.carryLen = buf.length - trailStart
  if (s.carryLen > 0) {
    if (s.carryBuf === undefined || s.carryLen > s.carryBuf.length) {
      s.carryBuf = Buffer.allocUnsafe(s.carryLen)
    }
    buf.copy(s.carryBuf, 0, trailStart, buf.length)
  }
}

function finalizeOutput(s: LoadState, boundaryMarker: Buffer): void {
  if (s.carryLen > 0) {
    const cb = s.carryBuf!
    if (hasPrefix(cb, ATTR_SNAP_PREFIX, 0, s.carryLen)) {
      s.lastSnapSrc = cb
      s.lastSnapLen = s.carryLen
    } else {
      const carrySlice = cb.subarray(0, s.carryLen)
      if (
        carrySlice.includes(boundaryMarker) &&
        carrySlice.includes(SYSTEM_TYPE_MARKER)
      ) {
        const hit = parseBoundaryLine(cb.toString('utf-8', 0, s.carryLen))
        if (hit?.hasPreservedSegment) {
          s.hasPreservedSegment = true
        } else if (hit) {
          s.out.len = 0
          s.boundaryStartOffset = s.bufFileOff
          s.hasPreservedSegment = false
          s.lastSnapSrc = null
        }
      }
      sinkWrite(s.out, cb, 0, s.carryLen)
    }
  }
  if (s.lastSnapSrc) {
    if (s.out.len > 0 && s.out.buf[s.out.len - 1] !== LF) {
      sinkWrite(s.out, LF_BYTE, 0, 1)
    }
    sinkWrite(s.out, s.lastSnapSrc, 0, s.lastSnapLen)
  }
}

export async function readTranscriptForLoad(
  filePath: string,
  fileSize: number,
): Promise<{
  boundaryStartOffset: number
  postBoundaryBuf: Buffer
  hasPreservedSegment: boolean
}> {
  const boundaryMarker = compactBoundaryMarker()
  const CHUNK_SIZE = TRANSCRIPT_READ_CHUNK_SIZE

  const s: LoadState = {
    out: {
      // Gated callers enter with fileSize > 5MB, so min(fileSize, 8MB) lands
      // in [5, 8]MB; large boundaryless sessions (24-31MB output) take 2
      // grows. Ungated callers (attribution.ts) pass small files too — the
      // min just right-sizes the initial buf, no grows.
      buf: Buffer.allocUnsafe(Math.min(fileSize, 8 * 1024 * 1024)),
      len: 0,
      // +1: finalizeOutput may insert one LF between a non-LF-terminated
      // carry and the reordered last attr-snap (crash-truncated file).
      cap: fileSize + 1,
    },
    boundaryStartOffset: 0,
    hasPreservedSegment: false,
    lastSnapSrc: null,
    lastSnapLen: 0,
    lastSnapBuf: undefined,
    bufFileOff: 0,
    carryLen: 0,
    carryBuf: undefined,
    straddleSnapCarryLen: 0,
    straddleSnapTailEnd: 0,
  }

  const chunk = Buffer.allocUnsafe(CHUNK_SIZE)
  const fd = await fsOpen(filePath, 'r')
  try {
    let filePos = 0
    while (filePos < fileSize) {
      const { bytesRead } = await fd.read(
        chunk,
        0,
        Math.min(CHUNK_SIZE, fileSize - filePos),
        filePos,
      )
      if (bytesRead === 0) break
      filePos += bytesRead

      const chunkOff = processStraddle(s, chunk, bytesRead, boundaryMarker)
      if (chunkOff < 0) continue

      let buf: Buffer
      if (s.carryLen > 0) {
        const bufLen = s.carryLen + (bytesRead - chunkOff)
        buf = Buffer.allocUnsafe(bufLen)
        s.carryBuf!.copy(buf, 0, 0, s.carryLen)
        chunk.copy(buf, s.carryLen, chunkOff, bytesRead)
      } else {
        buf = chunk.subarray(chunkOff, bytesRead)
      }

      const r = scanChunkLines(s, buf, boundaryMarker)
      captureSnap(s, buf, chunk, r.lastSnapStart, r.lastSnapEnd)
      captureCarry(s, buf, r.trailStart)
      s.bufFileOff += r.trailStart
    }
    finalizeOutput(s, boundaryMarker)
  } finally {
    await fd.close()
  }

  return {
    boundaryStartOffset: s.boundaryStartOffset,
    postBoundaryBuf: s.out.buf.subarray(0, s.out.len),
    hasPreservedSegment: s.hasPreservedSegment,
  }
}

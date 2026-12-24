/**
 * densable 2.1.247 `Yt` / `Cf` / `buildWorkspaceDiffResponse` (`_45.js`).
 * Official: `async function Yt(t,n,i=bt)` — host, permissionContext, budget.
 * Do not rewrite `src/utils/gitDiff.ts`; this is the RC reporter.
 */

import { createHash } from 'crypto'
import { structuredPatch } from 'diff'
import { constants as fsConstants } from 'fs'
import { lstat, open, realpath } from 'fs/promises'
import { basename, dirname, isAbsolute, join } from 'path'
import type { ToolPermissionContext } from '../Tool.js'
import { getCwd } from '../utils/cwd.js'
import { execFileNoThrowWithCwd } from '../utils/execFileNoThrow.js'
import {
  fetchGitDiff,
  hunkRefForDiff,
  resolveBaseRefForDir,
} from '../utils/gitDiff.js'
import { formatLiteralGitPathspec, gitExe } from '../utils/git.js'
export { formatLiteralGitPathspec }
import {
  matchingRuleForInput,
  pathInAllowedWorkingPath,
} from '../utils/permissions/filesystem.js'
import {
  DEFAULT_WORKSPACE_DIFF_COMPUTE_BUDGET,
  type WorkspaceDiffComputeBudget,
} from './workspaceDiffBudget.js'

const BLOB_MODE = new Set(['100644', '100755', '100664'])
const MAX_FILE_BYTES = 10_000_000
const MAX_EDIT_LENGTH = 10_000
const AGGREGATE_HUNK_BYTES = 2_000_000
const MAX_HUNK_LINE_BYTES = 1_000_000
const MAX_HUNK_LINES = 400
const MAX_CONTEXT_FILE_BYTES = 256_000
const MAX_AGGREGATE_CONTEXT_BYTES = 1_000_000
const GIT_TIMEOUT_MS = 5000
const OID_RE = /^[0-9a-f]{40,64}$/

/**
 * Official 2.1.345 (#195): registry of workspace diff rootIds -> git toplevel
 * paths so Remote Control clients (`claude.ai/code`) can expand unchanged lines
 * around hunks using `anchor: { kind: 'diff_root' }` and `rootId`.
 */
const workspaceDiffRoots = new Map<string, string>()

export function registerWorkspaceDiffRoot(rootPath: string): string {
  const rootId = createHash('sha256')
    .update(rootPath)
    .digest('hex')
    .slice(0, 16)
  workspaceDiffRoots.set(rootId, rootPath)
  return rootId
}

export function resolveWorkspaceDiffRoot(rootId: string): string | undefined {
  return workspaceDiffRoots.get(rootId)
}

export type WorkspaceDiffHunk = {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

export type WorkspaceDiffFileHunks = {
  path: string
  hunks: WorkspaceDiffHunk[]
  /** Official 2.1.345 (#195): total line counts & expandable file lines for unchanged context. */
  oldLineCount?: number
  newLineCount?: number
  oldLines?: string[]
  newLines?: string[]
}

export type WorkspaceDiffPerFileStat = {
  path: string
  added: number
  removed: number
  isBinary: boolean
  isUntracked?: boolean
  preSession?: boolean
}

export type WorkspaceDiffSource =
  | { kind: 'working-tree' }
  | { kind: 'branch'; baseBranch: string; baseRef: string }

export type WorkspaceDiffPayload = {
  stats: {
    filesCount: number
    linesAdded: number
    linesRemoved: number
  }
  perFileStats: WorkspaceDiffPerFileStat[]
  hunks: WorkspaceDiffFileHunks[]
  skippedLarge: string[]
  restricted: string[]
  /** Official 2.1.345 (#195): paths whose diff hunks were capped at MAX_HUNK_LINES. */
  lineCapped?: string[]
  /** Official 2.1.345 (#195): diff root identifier for expanding unchanged lines via read_file. */
  rootId?: string
  source: WorkspaceDiffSource
}

export type WorkspaceDiffResponse = { diff: WorkspaceDiffPayload | null }

type TreeEntry = { mode: string; oid: string; size: number }

function gitArgs(args: string[]): string[] {
  const withLocks =
    args[0] === '--no-optional-locks' ? args : ['--no-optional-locks', ...args]
  return [
    '--literal-pathspecs',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=',
    '-c',
    'diff.suppressBlankEmpty=false',
    ...withLocks,
  ]
}

function gitOpts(cwd: string, envOverride?: NodeJS.ProcessEnv) {
  return {
    cwd,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      ...envOverride,
    },
    timeout: GIT_TIMEOUT_MS,
    preserveOutputOnError: false,
    maxBuffer: 10_000_000,
  }
}

/** densable `Pt` — refuse quoted / control / absolute / copy-rename paths. */
function isSafeGitPath(path: string): boolean {
  if (path.length === 0 || path.startsWith('"')) return false
  // Official `_45` `Pt`: reject C0 + DEL. Contract regex, not a lint sample.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: densable Pt
  if (/[\u0000-\u001f\u007f]/.test(path)) return false
  if (path.startsWith('-') || path.startsWith(':') || isAbsolute(path)) {
    return false
  }
  if (path.includes(' => ')) return false
  return path
    .split('/')
    .every(part => part !== '' && part !== '.' && part !== '..')
}

/** densable `$2a` / `gi` — `rev-parse --show-toplevel`. Yt calls `A()` with no abort. */
export async function showGitToplevel(): Promise<string | null> {
  const { stdout, code } = await execFileNoThrowWithCwd(
    gitExe(),
    gitArgs(['--no-optional-locks', 'rev-parse', '--show-toplevel']),
    gitOpts(getCwd()),
  )
  if (code !== 0 || stdout.trim() === '') return null
  return stdout.trim()
}

async function lsTree(
  root: string,
  ref: string,
  paths: string[],
): Promise<Map<string, TreeEntry> | null> {
  // Note: `gitArgs()` already prepends `--literal-pathspecs` (matching official
  // `chunk-1hq1b94f.js` `H(e)`), so glob chars like `[id]` and `*` are treated
  // literally without `:(literal)` prefixing (which under `--literal-pathspecs`
  // would match literal filenames starting with `:(literal)`).
  const { stdout, code } = await execFileNoThrowWithCwd(
    gitExe(),
    gitArgs(['ls-tree', '-r', '-l', '-z', '--full-tree', ref, '--', ...paths]),
    gitOpts(root),
  )
  if (code !== 0) return null
  const out = new Map<string, TreeEntry>()
  for (const row of stdout.split('\0')) {
    if (!row) continue
    const match = row.match(/^(\d{6}) (\S+) ([0-9a-f]{40,64}) +(\d+|-)\t(.+)$/s)
    if (!match) continue
    const mode = match[1] ?? ''
    const kind = match[2]
    const oid = match[3] ?? ''
    const sizeRaw = match[4]
    const path = match[5]
    if (path === undefined) continue
    out.set(path, {
      mode,
      oid,
      size: kind === 'blob' && sizeRaw !== '-' ? Number(sizeRaw) : -1,
    })
  }
  return out
}

async function lsIndex(
  root: string,
  paths: string[],
): Promise<Map<string, TreeEntry> | null> {
  const { stdout, code } = await execFileNoThrowWithCwd(
    gitExe(),
    gitArgs(['ls-files', '--stage', '-z', '--', ...paths]),
    gitOpts(root),
  )
  if (code !== 0) return null
  const out = new Map<string, TreeEntry>()
  const conflicted = new Set<string>()
  for (const row of stdout.split('\0')) {
    if (!row) continue
    const match = row.match(/^(\d{6}) ([0-9a-f]{40,64}) (\d+)\t(.+)$/s)
    if (!match) continue
    const mode = match[1] ?? ''
    const oid = match[2] ?? ''
    const stage = match[3]
    const path = match[4]
    if (path === undefined) continue
    if (stage !== '0') {
      conflicted.add(path)
      continue
    }
    out.set(path, { mode, oid, size: -1 })
  }
  for (const path of conflicted) out.delete(path)
  if (out.size === 0) return out
  const oids = [...new Set([...out.values()].map(entry => entry.oid))]
  const check = await execFileNoThrowWithCwd(
    gitExe(),
    gitArgs(['cat-file', '--batch-check=%(objectname) %(objectsize)']),
    { ...gitOpts(root), input: `${oids.join('\n')}\n` },
  )
  if (check.code !== 0) return null
  const sizes = new Map<string, number>()
  for (const line of check.stdout.split('\n')) {
    const match = line.match(/^([0-9a-f]{40,64}) (\d+)$/)
    if (match?.[1] !== undefined) sizes.set(match[1], Number(match[2]))
  }
  for (const [path, entry] of out) {
    const size = sizes.get(entry.oid)
    if (size === undefined) out.delete(path)
    else entry.size = size
  }
  return out
}

async function catBlob(root: string, oid: string): Promise<string | null> {
  if (!OID_RE.test(oid)) return null
  const { stdout, code } = await execFileNoThrowWithCwd(
    gitExe(),
    gitArgs(['cat-file', 'blob', oid]),
    { ...gitOpts(root), maxBuffer: MAX_FILE_BYTES + 65536 },
  )
  return code === 0 ? stdout : null
}

function pathIsReadable(
  absPath: string,
  permissionContext: ToolPermissionContext,
): boolean {
  if (!pathInAllowedWorkingPath(absPath, permissionContext)) return false
  if (matchingRuleForInput(absPath, permissionContext, 'read', 'deny')) {
    return false
  }
  if (matchingRuleForInput(absPath, permissionContext, 'read', 'ask')) {
    return false
  }
  return true
}

type WorktreeFile =
  | { kind: 'missing' }
  | { kind: 'restricted' }
  | { kind: 'too-large' }
  | { kind: 'ok'; content: string }

/** densable `_45` `Ot` — regular file, nlink 1, identity, read gate. */
export async function readWorktreeFile(
  absPath: string,
  permissionContext: ToolPermissionContext,
  maxBytes: number = MAX_FILE_BYTES,
): Promise<WorktreeFile> {
  if (process.platform === 'win32') {
    const pre = await lstat(absPath).catch(() => null)
    if (pre === null) return { kind: 'missing' }
    if (pre.isSymbolicLink() || !pre.isFile()) return { kind: 'restricted' }
  }
  const openFlags =
    process.platform === 'win32'
      ? fsConstants.O_RDONLY
      : fsConstants.O_RDONLY |
        (fsConstants.O_NOFOLLOW ?? 0) |
        (fsConstants.O_NONBLOCK ?? 0)
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(absPath, openFlags)
  } catch (err) {
    const code = (err as { code?: string })?.code
    return code === 'ENOENT' ? { kind: 'missing' } : { kind: 'restricted' }
  }
  try {
    const stat = await handle.stat({ bigint: true })
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.dev === 0n ||
      stat.ino === 0n
    ) {
      return { kind: 'restricted' }
    }
    let resolved: string
    try {
      resolved = await realpath(absPath)
    } catch {
      return { kind: 'restricted' }
    }
    if (!pathIsReadable(resolved, permissionContext)) {
      return { kind: 'restricted' }
    }
    // Verify opened fd matches lstat(resolved) (dev, ino) to close TOCTOU symlink swaps.
    const resolvedStat = await lstat(resolved, { bigint: true }).catch(
      () => null,
    )
    if (
      resolvedStat === null ||
      !resolvedStat.isFile() ||
      resolvedStat.dev !== stat.dev ||
      resolvedStat.ino !== stat.ino
    ) {
      return { kind: 'restricted' }
    }
    if (stat.size > BigInt(maxBytes)) return { kind: 'too-large' }
    const chunks: Buffer[] = []
    let totalBytes = 0
    const readChunkSize = 64 * 1024
    const scratch = Buffer.allocUnsafe(readChunkSize)
    while (true) {
      const toRead = Math.min(readChunkSize, maxBytes + 1 - totalBytes)
      const { bytesRead } = await handle.read(scratch, 0, toRead, null)
      if (bytesRead === 0) break
      totalBytes += bytesRead
      if (totalBytes > maxBytes) return { kind: 'too-large' }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)))
    }
    const buf =
      chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes)
    return { kind: 'ok', content: buf.toString('utf-8') }
  } catch {
    return { kind: 'restricted' }
  } finally {
    await handle.close().catch(() => {})
  }
}

async function pathIsReadableResolved(
  absPath: string,
  permissionContext: ToolPermissionContext,
): Promise<boolean> {
  try {
    const resolved = await realpath(absPath)
    return pathIsReadable(resolved, permissionContext)
  } catch (err) {
    if ((err as { code?: string })?.code !== 'ENOENT') return false
    let parent = dirname(absPath)
    const parts = [basename(absPath)]
    for (let i = 0; i < 64; i++) {
      try {
        const resolved = await realpath(parent)
        return pathIsReadable(join(resolved, ...parts), permissionContext)
      } catch (inner) {
        if ((inner as { code?: string })?.code !== 'ENOENT') return false
        const next = dirname(parent)
        if (next === parent) return false
        parts.unshift(basename(parent))
        parent = next
      }
    }
    return false
  }
}

function containsNul(text: string): boolean {
  return text.slice(0, 8000).includes('\0')
}

/**
 * Official 2.1.348 (#501): True when a file has an active repository git
 * filter (e.g. `nbstripout`, `lfs`) or custom `working-tree-encoding`.
 * Diff views in sandboxed, cloud, and Remote Control sessions show no content
 * for such files so repo-defined filters are never run or mismatched.
 */
export function hasActiveRepoGitFilter(
  attrs:
    | {
        filter?: string
        workingTreeEncoding?: string
      }
    | undefined,
): boolean {
  if (!attrs) return false
  const filterVal = attrs.filter
  if (
    filterVal !== undefined &&
    filterVal !== 'unspecified' &&
    filterVal !== 'unset' &&
    filterVal !== 'false'
  ) {
    return true
  }
  const encodingVal = attrs.workingTreeEncoding
  if (
    encodingVal !== undefined &&
    encodingVal !== 'unspecified' &&
    encodingVal !== 'unset'
  ) {
    return true
  }
  return false
}

function applyEol(
  content: string,
  attrs:
    | {
        text: string
        eol: string
        filter: string
        workingTreeEncoding: string
      }
    | undefined,
  autocrlf: 'true' | 'input' | false,
  blob: string,
): string | 'unsupported' {
  if (!attrs) return content
  if (hasActiveRepoGitFilter(attrs)) {
    return 'unsupported'
  }
  if (attrs.text === 'unset') return content
  let normalize: boolean
  if (attrs.text === 'set') normalize = false
  else if (attrs.text === 'auto') normalize = true
  else if (attrs.text === 'unspecified') {
    if (autocrlf === 'true' || autocrlf === 'input') normalize = true
    else if (attrs.eol === 'crlf' || attrs.eol === 'lf') normalize = true
    else return content
  } else return content
  if (!content.includes('\r\n')) return content
  if (normalize && (containsNul(content) || blob.includes('\r\n')))
    return content
  return content.replaceAll('\r\n', '\n')
}

async function loadCheckAttr(
  root: string,
  paths: string[],
): Promise<Map<
  string,
  {
    text: string
    eol: string
    filter: string
    workingTreeEncoding: string
  }
> | null> {
  const { stdout, code } = await execFileNoThrowWithCwd(
    gitExe(),
    gitArgs([
      'check-attr',
      '-z',
      'text',
      'eol',
      'filter',
      'working-tree-encoding',
      '--',
      ...paths,
    ]),
    gitOpts(root),
  )
  if (code !== 0) return null
  const out = new Map<
    string,
    {
      text: string
      eol: string
      filter: string
      workingTreeEncoding: string
    }
  >()
  const parts = stdout.split('\0')
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const path = parts[i]
    const attr = parts[i + 1]
    const value = parts[i + 2]
    if (path === undefined || attr === undefined || value === undefined)
      continue
    let row = out.get(path)
    if (!row) {
      row = {
        text: 'unspecified',
        eol: 'unspecified',
        filter: 'unspecified',
        workingTreeEncoding: 'unspecified',
      }
      out.set(path, row)
    }
    if (attr === 'text') row.text = value
    else if (attr === 'eol') row.eol = value
    else if (attr === 'filter') row.filter = value
    else if (attr === 'working-tree-encoding') row.workingTreeEncoding = value
  }
  return out
}

async function loadAutocrlf(root: string): Promise<'true' | 'input' | false> {
  const { stdout, code } = await execFileNoThrowWithCwd(
    gitExe(),
    gitArgs(['config', '--get', 'core.autocrlf']),
    gitOpts(root),
  )
  if (code !== 0) return false
  const value = stdout.trim().toLowerCase()
  if (value === 'true') return 'true'
  if (value === 'input') return 'input'
  return false
}

/** densable `Bt` — structuredPatch; null when the per-file budget expires. */
function diffHunks(
  oldText: string,
  newText: string,
  timeoutMs: number,
  contextLines = 3,
): WorkspaceDiffHunk[] | null {
  const started = Date.now()
  try {
    const patch = structuredPatch('a', 'b', oldText, newText, '', '', {
      context: contextLines,
      maxEditLength: MAX_EDIT_LENGTH,
    })
    if (Date.now() - started > timeoutMs) return null
    if (!patch) return null
    return patch.hunks
      .map(hunk => ({
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        lines: hunk.lines.filter(line => !line.startsWith('\\')),
      }))
      .filter(hunk => hunk.lines.length > 0)
  } catch {
    return null
  }
}

/** densable `xt` — cap remaining hunk lines and report whether any lines were truncated. */
function capHunkLines(hunks: WorkspaceDiffHunk[]): {
  hunks: WorkspaceDiffHunk[]
  capped: boolean
} {
  let remaining = MAX_HUNK_LINES
  let capped = false
  const out: WorkspaceDiffHunk[] = []
  for (const hunk of hunks) {
    if (remaining <= 0) {
      capped = true
      break
    }
    if (hunk.lines.length > remaining) {
      capped = true
    }
    const lines = hunk.lines.slice(0, remaining)
    remaining -= lines.length
    out.push({ ...hunk, lines })
  }
  return { hunks: out, capped }
}

function splitFileLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return lines
}

/**
 * Official 2.1.345 (#195): read an explicit line range of a workspace file
 * anchored to a previously returned `rootId` so `claude.ai/code` can expand
 * unchanged lines on demand.
 */
export async function readWorkspaceDiffContextLines(opts: {
  rootId: string
  path: string
  permissionContext: ToolPermissionContext
  startLine?: number
  endLine?: number
}): Promise<
  | { ok: true; lines: string[]; totalLines: number; startLine: number }
  | { ok: false; error: string }
> {
  const rootPath = resolveWorkspaceDiffRoot(opts.rootId)
  if (!rootPath) {
    return { ok: false, error: 'Unknown workspace diff rootId' }
  }
  if (!isSafeGitPath(opts.path)) {
    return { ok: false, error: 'Invalid workspace diff path' }
  }
  const abs = join(rootPath, opts.path)
  const file = await readWorktreeFile(abs, opts.permissionContext)
  if (file.kind !== 'ok') {
    return { ok: false, error: `Cannot read file (${file.kind})` }
  }
  const allLines = splitFileLines(file.content)
  const start = Math.max(1, opts.startLine ?? 1)
  const end = Math.min(allLines.length, opts.endLine ?? allLines.length)
  return {
    ok: true,
    lines: start <= end ? allLines.slice(start - 1, end) : [],
    totalLines: allLines.length,
    startLine: start,
  }
}

async function resolveWorktreeMergeBase(
  root: string,
  baseBranch: string,
  baseRef?: string,
): Promise<string | null> {
  const candidates = [baseRef, baseBranch].filter(
    (c): c is string => typeof c === 'string' && c.length > 0,
  )
  for (const candidate of candidates) {
    const mb = await execFileNoThrowWithCwd(
      gitExe(),
      gitArgs(['merge-base', candidate, 'HEAD']),
      gitOpts(root),
    )
    const oid = mb.stdout.trim()
    if (mb.code === 0 && OID_RE.test(oid)) {
      return oid
    }
    if (OID_RE.test(candidate)) {
      return candidate
    }
  }
  return null
}

/**
 * densable 2.1.247 `Yt(t,n,i=bt)`.
 * `host` is official `ns().host` (WeakMap key on `hi`); local fetchGitDiff
 * does not take it. Keep the argument so `/remote-control` can pass a host
 * and register `onGetWorkspaceDiff`.
 */
/**
 * Official 2.1.323 #2080: git's well-known empty-blob SHA-1 (used by `git add -N`
 * intent-to-add index entries before the first commit).
 */
const GIT_EMPTY_BLOB_OID = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'

/**
 * Official 2.1.323 #2080: discover intent-to-add (`git add -N`) paths in the
 * index (e.g. before the first commit when `git diff --cached` omits them).
 */
export async function listIntentToAddFiles(root: string): Promise<string[]> {
  const res = await execFileNoThrowWithCwd(
    gitExe(),
    gitArgs(['--no-optional-locks', 'status', '--porcelain=v1', '-z']),
    gitOpts(root),
  )
  if (res.code !== 0 || !res.stdout) return []
  const out: string[] = []
  const entries = res.stdout.split('\0')
  for (let i = 0; i < entries.length; i++) {
    const rec = entries[i]
    if (!rec || rec.length < 4) continue
    const x = rec[0]
    const y = rec[1]
    // Porcelain v1 -z: rename ('R') and copy ('C') emit a second NUL-delimited
    // token for the source path; skip it so it cannot be parsed as a status row.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i++
      continue
    }
    // Porcelain v1: ' A' (space + A) is an intent-to-add (`git add -N`) entry.
    if (x === ' ' && y === 'A') {
      const p = rec.slice(3)
      if (isSafeGitPath(p)) out.push(p)
    }
  }
  return out
}

export async function buildWorkspaceDiffResponse(
  _host: object,
  permissionContext: ToolPermissionContext,
  budget: WorkspaceDiffComputeBudget = DEFAULT_WORKSPACE_DIFF_COMPUTE_BUDGET,
  opts?: { contextLines?: number },
): Promise<WorkspaceDiffResponse> {
  const rootBefore = await showGitToplevel()
  if (rootBefore === null) return { diff: null }
  const stats = await fetchGitDiff('auto')
  if (stats === null) return { diff: null }
  const rootAfter = await showGitToplevel()
  if (rootAfter === null || rootAfter !== rootBefore) return { diff: null }

  // Official 2.1.345 (#38): when inside a worktree session, diff against the
  // branch the worktree was created from instead of always falling back to
  // origin/HEAD.
  let diffSource: WorkspaceDiffSource = stats.source
  let ref = hunkRefForDiff(stats)
  const { resolveWorktreeBaseBranchForDiff } = await import(
    '../utils/worktree.js'
  )
  const worktreeBase =
    resolveWorktreeBaseBranchForDiff(rootAfter) ??
    resolveWorktreeBaseBranchForDiff(getCwd())
  if (worktreeBase) {
    const resolvedBaseRef = await resolveWorktreeMergeBase(
      rootAfter,
      worktreeBase.baseBranch,
      worktreeBase.baseRef,
    )
    if (resolvedBaseRef) {
      diffSource = {
        kind: 'branch',
        baseBranch: worktreeBase.baseBranch,
        baseRef: resolvedBaseRef,
      }
      ref = resolvedBaseRef
    }
  } else {
    // Official 2.1.337 `Sn(e)` (`chunk-v08cfrc7.js`): multi-repo checkout base ref
    // from CLAUDE_CODE_REPO_CHECKOUTS + CLAUDE_CODE_BASE_REFS / CLAUDE_CODE_BASE_REF.
    const checkoutBaseRef = resolveBaseRefForDir(rootAfter)
    if (typeof checkoutBaseRef === 'string') {
      const resolvedBaseRef = await resolveWorktreeMergeBase(
        rootAfter,
        checkoutBaseRef,
        checkoutBaseRef,
      )
      if (resolvedBaseRef) {
        diffSource = {
          kind: 'branch',
          baseBranch: checkoutBaseRef,
          baseRef: resolvedBaseRef,
        }
        ref = resolvedBaseRef
      }
    }
  }

  // Official 2.1.345 (#195): register diff rootId so claude.ai/code can expand
  // unchanged file lines around hunks via read_file (anchor: diff_root).
  const rootId = registerWorkspaceDiffRoot(rootAfter)

  const wrap = (bundle: {
    hunks: WorkspaceDiffFileHunks[]
    skippedLarge: string[]
    restricted: string[]
    lineCapped?: string[]
  }): WorkspaceDiffResponse => ({
    diff: {
      stats: stats.stats,
      perFileStats: Array.from(stats.perFileStats, ([path, file]) => ({
        path,
        ...file,
      })),
      hunks: bundle.hunks,
      skippedLarge: bundle.skippedLarge,
      restricted: bundle.restricted,
      ...(bundle.lineCapped && bundle.lineCapped.length > 0
        ? { lineCapped: bundle.lineCapped }
        : {}),
      rootId,
      source: diffSource,
    },
  })

  const files: string[] = []
  for (const [path, file] of stats.perFileStats) {
    if (file.isUntracked || file.isBinary || !isSafeGitPath(path)) continue
    files.push(path)
  }
  const cached = ref === '--cached'
  if (!cached && ref !== 'HEAD' && !OID_RE.test(ref)) {
    return wrap({ hunks: [], skippedLarge: [], restricted: [] })
  }

  // Official 2.1.323 #2080: before the first commit (`ref === '--cached'`),
  // include files added with `git add -N` (intent-to-add) which `git diff --cached`
  // omits because their index entry is an empty placeholder.
  const intentToAddSet = new Set<string>()
  if (cached) {
    const itaPaths = await listIntentToAddFiles(rootAfter)
    for (const p of itaPaths) {
      intentToAddSet.add(p)
      if (!stats.perFileStats.has(p)) {
        stats.perFileStats.set(p, {
          added: 0,
          removed: 0,
          isBinary: false,
          isUntracked: false,
        })
        stats.stats.filesCount += 1
      }
      if (!files.includes(p)) {
        files.push(p)
      }
    }
  }

  if (files.length === 0) {
    return wrap({ hunks: [], skippedLarge: [], restricted: [] })
  }

  const tree = cached
    ? await lsIndex(rootAfter, files)
    : await lsTree(rootAfter, ref, files)
  if (tree === null) {
    return wrap({ hunks: [], skippedLarge: [], restricted: [] })
  }

  let dirtyCached: Set<string> | null = null
  if (cached) {
    const numstat = await execFileNoThrowWithCwd(
      gitExe(),
      gitArgs([
        '--no-optional-locks',
        '-c',
        'diff.relative=false',
        '-c',
        'diff.suppressBlankEmpty=false',
        'diff',
        '--numstat',
      ]),
      gitOpts(rootAfter),
    )
    if (numstat.code !== 0) {
      return wrap({ hunks: [], skippedLarge: [], restricted: [] })
    }
    dirtyCached = new Set(
      numstat.stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => line.split('\t').slice(2).join('\t'))
        .filter(path => path.length > 0),
    )
  }

  // Official 2.1.348 (#501): Always inspect git `filter` attributes (including
  // staged/`cached` diffs) so files transformed by repo git filters (such as
  // notebooks under `nbstripout`) show no content in diff views.
  const attrs = await loadCheckAttr(rootAfter, files)
  const autocrlf = cached ? false : await loadAutocrlf(rootAfter)
  const skippedLarge: string[] = []
  const restricted: string[] = []
  const lineCapped: string[] = []
  const hunks: WorkspaceDiffFileHunks[] = []
  let remainingBytes = AGGREGATE_HUNK_BYTES
  let remainingContextBytes = MAX_AGGREGATE_CONTEXT_BYTES
  let remainingMs = budget.totalMs
  const contextLines =
    typeof opts?.contextLines === 'number' &&
    Number.isFinite(opts.contextLines) &&
    opts.contextLines >= 0
      ? Math.min(Math.floor(opts.contextLines), 1000)
      : 3

  for (const path of files) {
    await new Promise<void>(resolve => setImmediate(resolve))
    const abs = join(rootAfter, path)
    if (!pathIsReadable(abs, permissionContext)) {
      restricted.push(path)
      continue
    }
    if (hasActiveRepoGitFilter(attrs?.get(path))) {
      continue
    }
    const entry = tree.get(path)
    if (entry && !BLOB_MODE.has(entry.mode)) continue
    if (entry && (entry.size < 0 || entry.size > MAX_FILE_BYTES)) {
      skippedLarge.push(path)
      continue
    }

    let oldText = ''
    let newText: string
    if (cached) {
      const isIntentToAdd =
        intentToAddSet.has(path) ||
        (entry !== undefined &&
          entry.oid === GIT_EMPTY_BLOB_OID &&
          dirtyCached?.has(path) === true)
      if (isIntentToAdd) {
        const worktree = await readWorktreeFile(abs, permissionContext)
        if (worktree.kind === 'restricted') {
          restricted.push(path)
          continue
        }
        if (worktree.kind === 'too-large') {
          skippedLarge.push(path)
          continue
        }
        if (worktree.kind !== 'ok') continue
        newText = worktree.content
        const lineCount = newText ? newText.split('\n').length : 0
        const existingStat = stats.perFileStats.get(path)
        if (existingStat && existingStat.added === 0 && lineCount > 0) {
          existingStat.added = lineCount
          stats.stats.linesAdded += lineCount
        }
      } else {
        if (!entry || dirtyCached?.has(path)) continue
        if (!(await pathIsReadableResolved(abs, permissionContext))) {
          restricted.push(path)
          continue
        }
        const blob = await catBlob(rootAfter, entry.oid)
        if (blob === null) continue
        newText = blob
      }
    } else {
      const worktree = await readWorktreeFile(abs, permissionContext)
      if (worktree.kind === 'restricted') {
        restricted.push(path)
        continue
      }
      if (worktree.kind === 'too-large') {
        skippedLarge.push(path)
        continue
      }
      if (worktree.kind === 'missing') {
        if (!entry) continue
        if (!(await pathIsReadableResolved(abs, permissionContext))) {
          restricted.push(path)
          continue
        }
      }
      if (entry) {
        const blob = await catBlob(rootAfter, entry.oid)
        if (blob === null) continue
        oldText = blob
      }
      if (worktree.kind === 'missing') newText = ''
      else {
        const normalized = applyEol(
          worktree.content,
          attrs?.get(path),
          autocrlf,
          oldText,
        )
        if (normalized === 'unsupported') continue
        newText = normalized
      }
    }

    if (remainingMs <= 0) {
      skippedLarge.push(path)
      continue
    }
    const started = Date.now()
    const computed = diffHunks(
      oldText,
      newText,
      Math.min(budget.perFileMs, remainingMs),
      contextLines,
    )
    remainingMs -= Date.now() - started
    if (computed === null) {
      skippedLarge.push(path)
      continue
    }
    const cappedResult = capHunkLines(computed)
    const capped = cappedResult.hunks
    if (capped.length === 0) continue
    const bytes = capped.reduce(
      (sum, hunk) =>
        sum + hunk.lines.reduce((inner, line) => inner + line.length + 1, 0),
      0,
    )
    if (bytes > MAX_HUNK_LINE_BYTES || bytes > remainingBytes) {
      skippedLarge.push(path)
      continue
    }
    remainingBytes -= bytes
    if (cappedResult.capped) {
      lineCapped.push(path)
    }

    // Official 2.1.345 (#195): include line counts and bounded full file lines
    // so claude.ai/code can expand unchanged lines without hiding them.
    const oldLinesArr = splitFileLines(oldText)
    const newLinesArr = splitFileLines(newText)
    const contextBytes = oldText.length + newText.length
    const includeFullLines =
      contextBytes <= MAX_CONTEXT_FILE_BYTES &&
      contextBytes <= remainingContextBytes
    if (includeFullLines) {
      remainingContextBytes -= contextBytes
    }
    hunks.push({
      path,
      hunks: capped,
      oldLineCount: oldLinesArr.length,
      newLineCount: newLinesArr.length,
      ...(includeFullLines
        ? { oldLines: oldLinesArr, newLines: newLinesArr }
        : {}),
    })
  }

  return wrap({ hunks, skippedLarge, restricted, lineCapped })
}

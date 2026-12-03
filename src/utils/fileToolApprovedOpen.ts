/**
 * densable 2.1.251 #6 — read opener `UWt` and write opener `DH`.
 *
 * After the permission check, Read/Write/Edit reopen with O_NOFOLLOW
 * (except Windows). Remaining gold callees: `ao` hop collector, `Ut`,
 * `I`, `aV`. `/proc/self/fd` is a single readlink of the opened fd, not
 * an ancestor walk of that fd path.
 */

import { constants } from 'fs'
import { homedir } from 'os'
import fsPromises, { type FileHandle, open, readlink } from 'fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'path'
import { getErrnoCode } from './errors.js'
import {
  getFsImplementation,
  isWindowsDriveRoot,
  resolveDeepestExistingAncestorSync,
  safeResolvePath,
} from './fsOperations.js'
import {
  expandPath,
  isNtObjectNamespacePath,
  isUncOrNtObjectPath,
  isWslUncPath,
} from './path.js'
import { getPlatform, type Platform } from './platform.js'
import { getBootstrapSession, RootSessionSlot } from './sessionRoot.js'
import { WRITE_STASH_EXPIRED } from './sessionSlots.js'

export class SymlinkResolutionChangedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SymlinkResolutionChangedError'
  }
}

/** densable `H` */
export function refusingReadAfterPermissionMessage(filePath: string): string {
  return `Refusing to read ${filePath}: its symlink resolution changed after permission was checked. If a link in the working directory is being rewritten concurrently, stop that and retry.`
}

/**
 * densable `I` @182186847 — DH parent symlink changed after the permission
 * check. Exact gold sentence (no concurrent-retry tail).
 */
export function refusingWriteAfterPermissionMessage(filePath: string): string {
  return `Refusing to write ${filePath}: its parent-directory symlink resolution changed after permission was checked.`
}

/** densable DH `bm` — final component is a symlink. */
export function refusingSymlinkLeafWriteMessage(filePath: string): string {
  return `Refusing to write ${filePath}: it is a symbolic link. Write to the link's target path instead.`
}

/** densable E2t resolution-changed error. */
export function refusingSearchAfterPermissionMessage(filePath: string): string {
  return `Refusing to search ${filePath}: its symlink resolution changed after permission was checked. If a link in the working directory is being rewritten concurrently, stop that and retry.`
}

/** densable E2t PATH-only ripgrep refusal. */
export function refusingPathOnlyRipgrepMessage(filePath: string): string {
  return `Refusing to search ${filePath}: ripgrep was found only by name on PATH, and a search outside the working directory cannot apply your Read deny rules in that configuration. Install ripgrep at an absolute path or search under the working directory.`
}

function readRefusal(filePath: string): SymlinkResolutionChangedError {
  return new SymlinkResolutionChangedError(
    refusingReadAfterPermissionMessage(filePath),
  )
}

/** densable `I` */
function writeRefusal(filePath: string): SymlinkResolutionChangedError {
  return new SymlinkResolutionChangedError(
    refusingWriteAfterPermissionMessage(filePath),
  )
}

export function pathAncestors(filePath: string): string[] {
  const out: string[] = []
  let cur = filePath
  for (;;) {
    out.push(cur)
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return out
}

export function pathIsApproved(
  approved: ReadonlySet<string>,
  filePath: string,
  platform?: Parameters<typeof isWindowsDriveRoot>[1],
): boolean {
  if (approved.has(filePath) || approved.has(filePath.normalize('NFC'))) {
    return true
  }
  if (isWindowsDriveRoot(filePath, platform)) {
    const drive = filePath[0]
    if (
      approved.has(`${drive}:\\`) ||
      approved.has(`${drive}:/`) ||
      approved.has(`${drive}:`)
    ) {
      return true
    }
  }
  try {
    return approved.has(resolve(filePath))
  } catch {
    return false
  }
}

type PendingApprovalEntry = {
  hops: Set<string>
  toolUseId?: string
}

type PendingApprovalStore = {
  byPath: Map<string, PendingApprovalEntry[]>
  byToolUse: Map<string, Set<string>>
  evictedToolUseKeys: Map<string, number>
  evictedUntaggedPaths: Map<string, number>
}

const MAX_PENDING_PER_PATH = 64
const MAX_PENDING_BY_TOOL_USE = 512
const MAX_EVICTED_TOOL_USE_KEYS = 4096
const EVICTED_APPROVAL_TTL_MS = 10 * 60 * 1000

const fallbackFileToolApprovedOpenSession = { root: {} as object }
const pendingApprovalBySession = new RootSessionSlot<PendingApprovalStore>(
  () => ({
    byPath: new Map(),
    byToolUse: new Map(),
    evictedToolUseKeys: new Map(),
    evictedUntaggedPaths: new Map(),
  }),
)

function getPendingApprovalStore(): PendingApprovalStore {
  try {
    const session = getBootstrapSession()
    if (session?.root) return pendingApprovalBySession.of(session)
  } catch {
    // Fall back when sessionRoot is mocked
  }
  return pendingApprovalBySession.of(fallbackFileToolApprovedOpenSession)
}

function pendingToolUseKey(toolUseId: string, absolute: string): string {
  return `${toolUseId}\0${absolute}`
}

function parsePendingToolUseKey(
  key: string,
): { toolUseId: string; absolute: string } | undefined {
  const sep = key.indexOf('\0')
  if (sep === -1) return undefined
  return { toolUseId: key.slice(0, sep), absolute: key.slice(sep + 1) }
}

function pruneExpiredEvictions(map: Map<string, number>, now: number): void {
  for (const [k, evictedAt] of map) {
    if (now - evictedAt > EVICTED_APPROVAL_TTL_MS) {
      map.delete(k)
    } else {
      // Map preserves insertion order; timestamps are monotonically non-decreasing.
      break
    }
  }
}

function recordEvictedToolUseKey(
  store: PendingApprovalStore,
  key: string,
): void {
  const now = Date.now()
  pruneExpiredEvictions(store.evictedToolUseKeys, now)
  store.evictedToolUseKeys.delete(key)
  store.evictedToolUseKeys.set(key, now)
  while (store.evictedToolUseKeys.size > MAX_EVICTED_TOOL_USE_KEYS) {
    const oldest = store.evictedToolUseKeys.keys().next().value
    if (oldest === undefined) break
    store.evictedToolUseKeys.delete(oldest)
  }
}

function recordEvictedUntaggedPath(
  store: PendingApprovalStore,
  absolute: string,
): void {
  const now = Date.now()
  pruneExpiredEvictions(store.evictedUntaggedPaths, now)
  store.evictedUntaggedPaths.delete(absolute)
  store.evictedUntaggedPaths.set(absolute, now)
  while (store.evictedUntaggedPaths.size > MAX_EVICTED_TOOL_USE_KEYS) {
    const oldest = store.evictedUntaggedPaths.keys().next().value
    if (oldest === undefined) break
    store.evictedUntaggedPaths.delete(oldest)
  }
}

function consumeValidEviction(map: Map<string, number>, key: string): boolean {
  const evictedAt = map.get(key)
  if (evictedAt === undefined) return false
  map.delete(key)
  return Date.now() - evictedAt <= EVICTED_APPROVAL_TTL_MS
}

function removeFromPathQueue(
  store: PendingApprovalStore,
  absolute: string,
  predicate: (entry: PendingApprovalEntry) => boolean,
): PendingApprovalEntry | undefined {
  const queue = store.byPath.get(absolute)
  if (!queue || queue.length === 0) return undefined
  const idx = queue.findIndex(predicate)
  if (idx === -1) return undefined
  const [removed] = queue.splice(idx, 1)
  if (queue.length === 0) {
    store.byPath.delete(absolute)
  }
  return removed
}

/** densable i3 expired throw @176443388 */
export function permissionCheckExpiredWriteMessage(filePath: string): string {
  return `Refusing to write ${filePath}: its permission check expired before it ran (too many concurrent file operations). Retry.`
}

export function permissionCheckExpiredReadMessage(filePath: string): string {
  return `Refusing to read ${filePath}: its permission check expired before it ran (too many concurrent file operations). Retry.`
}

export class PermissionCheckExpiredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PermissionCheckExpiredError'
  }
}

/** Call from checkPermissions so call() can see the pre-open snapshot. */
export function noteApprovedFileToolPath(
  filePath: string,
  toolUseId?: string,
): void {
  const absolute = expandPath(filePath)
  const hops = approvedPathSetFor(absolute)
  const store = getPendingApprovalStore()

  let queue = store.byPath.get(absolute)
  if (!queue) {
    queue = []
    store.byPath.set(absolute, queue)
  }
  if (toolUseId !== undefined) {
    // Replace any prior entry for the same (toolUseId, path) rather than duplicating
    const existingIdx = queue.findIndex(e => e.toolUseId === toolUseId)
    if (existingIdx !== -1) {
      queue.splice(existingIdx, 1)
    }
    const key = pendingToolUseKey(toolUseId, absolute)
    store.evictedToolUseKeys.delete(key)
    if (
      !store.byToolUse.has(key) &&
      store.byToolUse.size >= MAX_PENDING_BY_TOOL_USE
    ) {
      const oldestKey = store.byToolUse.keys().next().value
      if (oldestKey !== undefined) {
        store.byToolUse.delete(oldestKey)
        // Security (M4): clean up the paired `byPath` entry so unconsumed paths
        // never leak unboundedly, and record eviction so read-lane fails closed.
        const parsed = parsePendingToolUseKey(oldestKey)
        if (parsed !== undefined) {
          removeFromPathQueue(
            store,
            parsed.absolute,
            e => e.toolUseId === parsed.toolUseId,
          )
        }
        recordEvictedToolUseKey(store, oldestKey)
      }
    }
    store.byToolUse.set(key, hops)
  } else {
    store.evictedUntaggedPaths.delete(absolute)
  }
  if (queue.length >= MAX_PENDING_PER_PATH) {
    const dropped = queue.shift()
    if (dropped?.toolUseId !== undefined) {
      const droppedKey = pendingToolUseKey(dropped.toolUseId, absolute)
      store.byToolUse.delete(droppedKey)
      recordEvictedToolUseKey(store, droppedKey)
    } else if (dropped !== undefined) {
      recordEvictedUntaggedPath(store, absolute)
    }
  }
  queue.push({ hops, toolUseId })

  if (toolUseId !== undefined) {
    getBootstrapSession().writePermissionStash.stash(toolUseId, absolute, [
      ...hops,
    ])
  }
}

/**
 * Roll back a pre-permission snapshot when `checkPermissions` returned `deny`
 * so denied tool checks do not accumulate unconsumed entries in `byToolUse`.
 */
export function discardApprovedFileToolPath(
  filePath: string,
  toolUseId?: string,
): void {
  const absolute = expandPath(filePath)
  const store = getPendingApprovalStore()
  if (toolUseId !== undefined) {
    const key = pendingToolUseKey(toolUseId, absolute)
    store.byToolUse.delete(key)
    removeFromPathQueue(store, absolute, e => e.toolUseId === toolUseId)
    getBootstrapSession().writePermissionStash.consume(toolUseId, absolute)
  } else {
    removeFromPathQueue(store, absolute, e => e.toolUseId === undefined)
  }
}

/**
 * densable `i3` @176443367 — consume writePermissionStash, else per-toolUseId
 * or ref-counted per-path pending snapshot (so concurrent reads/writes of the
 * same path never evict each other's pre-permission snapshot). Evicted entries
 * fail closed with `PermissionCheckExpiredError` on BOTH write and read lanes.
 */
export function takeApprovedFileToolPath(
  filePath: string,
  toolUseId?: string,
  lane: 'write' | 'read' = 'read',
): Set<string> {
  const absolute = expandPath(filePath)
  const store = getPendingApprovalStore()
  if (toolUseId !== undefined && lane === 'write') {
    const consumed = getBootstrapSession().writePermissionStash.consume(
      toolUseId,
      absolute,
    )
    if (consumed === WRITE_STASH_EXPIRED) {
      throw new PermissionCheckExpiredError(
        permissionCheckExpiredWriteMessage(absolute),
      )
    }
    if (consumed !== undefined) {
      store.byToolUse.delete(pendingToolUseKey(toolUseId, absolute))
      removeFromPathQueue(store, absolute, e => e.toolUseId === toolUseId)
      return new Set(consumed)
    }
  }
  if (toolUseId !== undefined) {
    const key = pendingToolUseKey(toolUseId, absolute)
    const byId = store.byToolUse.get(key)
    if (byId !== undefined) {
      store.byToolUse.delete(key)
      removeFromPathQueue(store, absolute, e => e.toolUseId === toolUseId)
      return byId
    }
    // Security (M4 / R1-M1): fail CLOSED when this toolUseId's approval snapshot was
    // evicted within TTL, and consume (delete) the eviction key on throw rather than
    // latching an irreversible session-wide poison flag.
    if (consumeValidEviction(store.evictedToolUseKeys, key)) {
      throw new PermissionCheckExpiredError(
        lane === 'write'
          ? permissionCheckExpiredWriteMessage(absolute)
          : permissionCheckExpiredReadMessage(absolute),
      )
    }
    // Fall back only to an untagged entry (never steal another toolUseId's snapshot)
    const untagged = removeFromPathQueue(
      store,
      absolute,
      e => e.toolUseId === undefined,
    )
    if (untagged !== undefined) {
      return untagged.hops
    }
    if (consumeValidEviction(store.evictedUntaggedPaths, absolute)) {
      throw new PermissionCheckExpiredError(
        lane === 'write'
          ? permissionCheckExpiredWriteMessage(absolute)
          : permissionCheckExpiredReadMessage(absolute),
      )
    }
    return approvedPathSetFor(absolute)
  }
  const entry =
    removeFromPathQueue(store, absolute, e => e.toolUseId === undefined) ??
    removeFromPathQueue(store, absolute, () => true)
  if (entry !== undefined) {
    if (entry.toolUseId !== undefined) {
      store.byToolUse.delete(pendingToolUseKey(entry.toolUseId, absolute))
    }
    return entry.hops
  }
  if (consumeValidEviction(store.evictedUntaggedPaths, absolute)) {
    throw new PermissionCheckExpiredError(
      lane === 'write'
        ? permissionCheckExpiredWriteMessage(absolute)
        : permissionCheckExpiredReadMessage(absolute),
    )
  }
  return approvedPathSetFor(absolute)
}

export function clearApprovedFileToolPathsForTests(): void {
  const store = getPendingApprovalStore()
  store.byPath.clear()
  store.byToolUse.clear()
  store.evictedToolUseKeys.clear()
  store.evictedUntaggedPaths.clear()
}

export function getPendingApprovalStoreStatsForTests(): {
  byPathSize: number
  byToolUseSize: number
  evictedToolUseSize: number
} {
  const store = getPendingApprovalStore()
  return {
    byPathSize: store.byPath.size,
    byToolUseSize: store.byToolUse.size,
    evictedToolUseSize: store.evictedToolUseKeys.size,
  }
}

/** densable `jn(t)&&!Ds(t)||yr(t)` — UNC (not WSL) or NT-object. */
function isUncNtOrAutomount(filePath: string): boolean {
  return (
    (isUncOrNtObjectPath(filePath) && !isWslUncPath(filePath)) ||
    isNtObjectNamespacePath(filePath)
  )
}

/**
 * densable `tt` — Windows network UNC, or NT-object on any platform.
 * `return e==="windows"&&jn(t)&&!Ds(t)||yr(t)`
 */
function isNetworkSpecialPath(filePath: string, platform: Platform): boolean {
  return (
    (platform === 'windows' &&
      isUncOrNtObjectPath(filePath) &&
      !isWslUncPath(filePath)) ||
    isNtObjectNamespacePath(filePath)
  )
}

const PROC_FD_LEAF =
  /^(?:\/dev\/(?:stdin|stdout|stderr|fd\/\d+)|\/proc\/self\/fd\/\d+)$/

/**
 * densable `Ut` @182184813 — /proc/self/fd and /proc/<pid>/fd leaf paths.
 * Detector only; no ancestor walk.
 */
export function isProcFdPath(filePath: string): boolean {
  return (
    PROC_FD_LEAF.test(filePath) ||
    (/^\/proc\/\d+\/fd\/\d+$/.test(filePath) &&
      filePath.startsWith(`/proc/${process.pid}/fd/`))
  )
}

/**
 * densable `ao` @179108467 — symlink-hop collector of the user path (cap 64).
 * Never walks parents of `/proc/self/fd/${fd}`. `Yg` collapsed-landing is
 * ABSENT in 251 gold; hop loop + `Qx` + `Jo` remain.
 */
export function collectSymlinkHops(filePath: string): string[] {
  let t = filePath
  if (t === '~') t = homedir().normalize('NFC')
  else if (t.startsWith('~/')) {
    t = join(homedir().normalize('NFC'), t.slice(2))
  }
  const hops = new Set<string>()
  const fsImpl = getFsImplementation()
  hops.add(t)
  if (isUncNtOrAutomount(t)) return Array.from(hops)
  try {
    let current = t
    const visited = new Set<string>()
    const cap = 64
    for (let p = 0; p < cap; p++) {
      if (visited.has(current)) break
      visited.add(current)
      let target: string | undefined
      let code: string | undefined
      try {
        target = fsImpl.readlinkSync(current)
      } catch (err) {
        code = getErrnoCode(err)
      }
      if (target === undefined) {
        if (code === 'ENOENT') {
          if (current === t) {
            const collapsed = resolveDeepestExistingAncestorSync(fsImpl, t)
            if (collapsed !== undefined) hops.add(collapsed)
          }
        }
        break
      }
      const next = isAbsolute(target)
        ? target
        : resolve(dirname(current), target)
      hops.add(next)
      if (isUncNtOrAutomount(next)) return Array.from(hops)
      current = next
    }
  } catch {
    // hop walk is best-effort; Jo below still records the resolved leaf
  }
  const { resolvedPath, isSymlink, isCanonical } = safeResolvePath(fsImpl, t)
  if ((isSymlink || isCanonical) && resolvedPath !== t) hops.add(resolvedPath)
  if (isWindowsDriveRoot(t)) {
    const drive = t[0]
    hops.add(`${drive}:\\`)
    hops.add(`${drive}:/`)
  }
  return Array.from(hops)
}

/** Paths permission checked for `filePath` — densable `ao` hops. */
export function approvedPathSetFor(filePath: string): Set<string> {
  return new Set(collectSymlinkHops(filePath))
}

/**
 * densable UWt / Official 2.1.334 `Qee` (`chunk-zpyb6108.js @39000`):
 * `O_RDONLY | O_NOCTTY | O_NOFOLLOW` on POSIX (blocking). FIFOs are probed
 * non-blockingly with `| O_NONBLOCK` inside `openApprovedRead` and reopened
 * blocking without `O_NONBLOCK` whenever `!isFIFO()`.
 */
export function readOpenFlags(platform: Platform): number {
  const base =
    platform === 'windows'
      ? constants.O_RDONLY
      : constants.O_RDONLY | (constants.O_NOCTTY ?? 0)
  if (platform === 'windows') return base
  return base | (constants.O_NOFOLLOW ?? 0)
}

/** densable `It` @182184813 cluster — macos open-symlink bit. */
const MACOS_O_SYMLINK = 536870912
/** densable `Yt` — linux/wsl O_PATH. */
const LINUX_O_PATH = 2097152

/**
 * densable `aV` @182184937 — macos swaps O_NOFOLLOW for O_SYMLINK; EINVAL
 * falls back to the original flags.
 */
async function openMaybeFollow(
  filePath: string,
  flags: number,
  platform: Platform,
): Promise<FileHandle> {
  if (platform !== 'macos') return open(filePath, flags)
  try {
    return await open(
      filePath,
      (flags & ~(constants.O_NOFOLLOW ?? 0)) | MACOS_O_SYMLINK,
    )
  } catch (err) {
    if (getErrnoCode(err) === 'EINVAL') return open(filePath, flags)
    throw err
  }
}

/**
 * densable `ht` — abort-racing open. `useMacosSymlink` is gold's `o`.
 */
async function openAbortable(
  filePath: string,
  flags: number,
  platform: Platform,
  useMacosSymlink: boolean,
  signal?: AbortSignal,
): Promise<FileHandle> {
  signal?.throwIfAborted()
  const pending = useMacosSymlink
    ? openMaybeFollow(filePath, flags, platform)
    : open(filePath, flags)
  if (!signal) return pending
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([pending, aborted])
  } catch (err) {
    void pending.then(
      handle => handle.close(),
      () => {},
    )
    throw err
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export type ApprovedRead = {
  ioPath: string
  canonicalPath: string
  handle: FileHandle
  /** Official 2.1.332 #10: true when handle was opened non-blockingly on a FIFO. */
  polledPipe?: boolean
  close: () => Promise<void>
}

export type ReadBoundInodeIdentity = {
  dev: bigint
  ino: bigint
}

export type ProcFdFallbackMode = 'by-spelling' | 'refused'

async function readProcFdLink(
  fd: number,
  filePath: string,
  mode: ProcFdFallbackMode,
): Promise<string | undefined> {
  try {
    try {
      return await readlink(`/proc/self/fd/${fd}`)
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') return undefined
      throw err
    }
  } catch (err) {
    if (mode === 'by-spelling') return undefined
    const code = getErrnoCode(err)
    throw new SymlinkResolutionChangedError(
      `Refusing to read ${filePath}: the system would not say where it was opened (reading /proc/self/fd failed with ${code ?? 'an error'}), so it cannot be told apart from a path this session may not read.`,
    )
  }
}

/**
 * densable `due(e)` — snapshot `{ dev, ino }` of the last regular-file
 * spelling in `approved` for macOS `openReadBoundToApproval` (`wx`) fallback.
 */
export async function snapshotApprovedReadIdentity(
  approved: Iterable<string>,
): Promise<ReadBoundInodeIdentity | null> {
  const list = Array.from(approved)
  for (let i = list.length - 1; i >= 0; i--) {
    const candidate = list[i]!
    if (
      !isAbsolute(candidate) ||
      isUncOrNtObjectPath(candidate) ||
      isProcFdPath(candidate)
    ) {
      continue
    }
    try {
      const st = await fsPromises.lstat(candidate, { bigint: true })
      if (st.isFile()) {
        return { dev: st.dev, ino: st.ino }
      }
    } catch {
      // try earlier spelling
    }
  }
  return null
}

/**
 * densable 2.1.290 #96 `Nat` (`openReadBoundToApproval`) — open `filePath`
 * bound to `approved` spellings, optional `pinnedInode` (`due`), and
 * `/proc/self/fd` fallback mode (`'by-spelling' | 'refused'`).
 */
export async function openReadBoundToApproval(
  filePath: string,
  approved: ReadonlySet<string>,
  signal?: AbortSignal,
  pinnedInode?: ReadBoundInodeIdentity | null,
  procFdMode: ProcFdFallbackMode = 'by-spelling',
): Promise<ApprovedRead> {
  try {
    const opened = await openApprovedRead(filePath, approved, signal)
    const platform = getPlatform()
    if (
      (platform === 'linux' || platform === 'wsl') &&
      procFdMode !== 'by-spelling' &&
      !opened.ioPath.startsWith('/proc/')
    ) {
      const target = await readProcFdLink(
        opened.handle.fd,
        filePath,
        procFdMode,
      ).catch(async err => {
        await opened.close().catch(() => {})
        throw err
      })
      if (target !== undefined) {
        if (target !== opened.canonicalPath && !approved.has(target)) {
          await opened.close().catch(() => {})
          throw readRefusal(filePath)
        }
        return {
          ...opened,
          ioPath: `/proc/${process.pid}/fd/${opened.handle.fd}`,
        }
      }
    }
    return opened
  } catch (err) {
    const platform = getPlatform()
    if (
      platform === 'macos' &&
      pinnedInode != null &&
      err instanceof SymlinkResolutionChangedError
    ) {
      const flags = readOpenFlags('macos') & ~(constants.O_NOFOLLOW ?? 0)
      const list = Array.from(approved)
      for (let i = list.length - 1; i >= 0; i--) {
        const candidate = list[i]!
        if (
          !isAbsolute(candidate) ||
          isUncOrNtObjectPath(candidate) ||
          isProcFdPath(candidate)
        ) {
          continue
        }
        let handle: FileHandle
        try {
          handle = await openAbortable(
            candidate,
            flags | (constants.O_NONBLOCK ?? 0),
            'macos',
            false,
            signal,
          )
        } catch (openErr) {
          if (signal?.aborted) throw signal.reason ?? openErr
          continue
        }
        try {
          const st = await handle.stat({ bigint: true })
          if (
            st.isFile() &&
            st.dev === pinnedInode.dev &&
            st.ino === pinnedInode.ino
          ) {
            return {
              canonicalPath: candidate,
              ioPath: candidate,
              handle,
              close: () => handle.close(),
            }
          }
        } catch {
          // ignore stat failure and close
        }
        await handle.close().catch(() => {})
      }
    }
    throw err
  }
}

/**
 * densable `UWt` @182185287 — open `filePath` only if every `ao` hop and the
 * opened inode stay inside `approved`. Single `/proc/self/fd/${fd}` readlink;
 * no ancestor walk of that fd path. `Bt` is ABSENT — the pipe/socket special
 * `a` branch is omitted.
 */
export async function openApprovedRead(
  filePath: string,
  approved: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<ApprovedRead> {
  const hopsOk = new Set(approved)
  for (const hop of collectSymlinkHops(filePath)) {
    if (!hopsOk.has(hop)) throw readRefusal(filePath)
  }
  const platform = getPlatform()
  const withNofollow = readOpenFlags(platform)
  const nonBlockBit = platform === 'windows' ? 0 : (constants.O_NONBLOCK ?? 0)

  // Official 2.1.334 `Qee` (`chunk-zpyb6108.js @39500`): probe with `O_NONBLOCK`
  // on POSIX so unserved FIFOs never block in `open()`, check `isFIFO()`, and
  // if `!isFIFO()` close and reopen blocking WITHOUT `O_NONBLOCK`.
  const openProbingFifo = async (
    openPath: string,
    flags: number,
    useMacosSymlink: boolean,
  ): Promise<{ handle: FileHandle; polledPipe: boolean }> => {
    if (platform === 'windows' || nonBlockBit === 0 || isProcFdPath(openPath)) {
      const handle = await openAbortable(
        openPath,
        flags,
        platform,
        useMacosSymlink,
        signal,
      )
      return { handle, polledPipe: false }
    }
    const probed = await openAbortable(
      openPath,
      flags | nonBlockBit,
      platform,
      useMacosSymlink,
      signal,
    ).catch(err => {
      if (getErrnoCode(err) === 'EAGAIN') return undefined
      throw err
    })
    const isFifo =
      (await probed?.stat().catch(() => undefined))?.isFIFO() === true
    if (isFifo && probed !== undefined) {
      return { handle: probed, polledPipe: true }
    }
    if (probed !== undefined) {
      await probed.close().catch(() => {})
    }
    const handle = await openAbortable(
      openPath,
      flags,
      platform,
      useMacosSymlink,
      signal,
    )
    return { handle, polledPipe: false }
  }

  const openLeaf = async (
    openPath: string,
    skipMacosSymlink: boolean,
  ): Promise<ApprovedRead> => {
    if ((await fsPromises.lstat(openPath)).isSymbolicLink())
      throw readRefusal(filePath)
    const { handle, polledPipe } = await openProbingFifo(
      openPath,
      withNofollow,
      !skipMacosSymlink,
    )
    if (platform === 'linux' || platform === 'wsl') {
      let procTarget: string | null = null
      try {
        procTarget = await readlink(`/proc/self/fd/${handle.fd}`)
      } catch {
        procTarget = null
      }
      if (
        procTarget !== null &&
        procTarget !== openPath &&
        !hopsOk.has(procTarget)
      ) {
        await handle.close()
        throw readRefusal(filePath)
      }
      if (procTarget !== null) {
        return {
          ioPath: `/proc/${process.pid}/fd/${handle.fd}`,
          canonicalPath: openPath,
          handle,
          ...(polledPipe ? { polledPipe: true } : {}),
          close: () => handle.close(),
        }
      }
    }
    return {
      ioPath: openPath,
      canonicalPath: openPath,
      handle,
      ...(polledPipe ? { polledPipe: true } : {}),
      close: () => handle.close(),
    }
  }

  if (isNetworkSpecialPath(filePath, platform)) {
    return openLeaf(filePath, false)
  }

  const resolved = safeResolvePath(getFsImplementation(), filePath)
  if (!resolved.isCanonical) {
    if (resolved.isSymlink || resolved.resolvedPath !== filePath) {
      if (
        hopsOk.has(resolved.resolvedPath) &&
        isNetworkSpecialPath(resolved.resolvedPath, platform)
      ) {
        const opened =
          platform === 'macos'
            ? await openLeaf(resolved.resolvedPath, false)
            : await openLeaf(filePath, true)
        const again = safeResolvePath(getFsImplementation(), filePath)
        if (again.isCanonical || again.resolvedPath !== resolved.resolvedPath) {
          await opened.close()
          throw readRefusal(filePath)
        }
        return opened
      }
      throw readRefusal(filePath)
    }
    // Official 2.1.334 #10 (`Qee`): `safeResolvePath` intentionally returns
    // `isCanonical: false` for FIFOs to avoid blocking `realpathSync`. Probe
    // non-blockingly with `O_NOFOLLOW | O_NONBLOCK`; if it is an approved FIFO,
    // verify Linux `/proc/self/fd/${fd}` and post-open `collectSymlinkHops`
    // TOCTOU invariants before returning `{ handle: probed, polledPipe: true }`.
    const probed = await openAbortable(
      filePath,
      withNofollow | nonBlockBit,
      platform,
      false,
      signal,
    )
    try {
      const probedIsFifo =
        platform !== 'windows' &&
        (await probed
          .stat()
          .then(st => st.isFIFO())
          .catch(() => false))
      if (!probedIsFifo || !hopsOk.has(filePath)) {
        throw readRefusal(filePath)
      }
      let ioPath = filePath
      if (platform === 'linux' || platform === 'wsl') {
        let procTarget: string | null = null
        try {
          procTarget = await readlink(`/proc/self/fd/${probed.fd}`)
        } catch {
          procTarget = null
        }
        if (procTarget !== null) {
          if (procTarget !== filePath && !hopsOk.has(procTarget)) {
            throw readRefusal(filePath)
          }
          ioPath = `/proc/${process.pid}/fd/${probed.fd}`
        }
      }
      if (ioPath === filePath) {
        for (const hop of collectSymlinkHops(filePath)) {
          if (!hopsOk.has(hop)) throw readRefusal(filePath)
        }
      }
      return {
        canonicalPath: filePath,
        ioPath,
        handle: probed,
        polledPipe: true,
        close: () => probed.close(),
      }
    } catch (err) {
      await probed.close().catch(() => {})
      throw err
    }
  }
  if (!hopsOk.has(resolved.resolvedPath)) throw readRefusal(filePath)
  const canonical = resolved.resolvedPath
  let handle: FileHandle
  let polledPipe = false
  try {
    const opened = await openProbingFifo(canonical, withNofollow, true)
    handle = opened.handle
    polledPipe = opened.polledPipe
  } catch (err) {
    if (getErrnoCode(err) === 'ELOOP') throw readRefusal(filePath)
    throw err
  }
  try {
    let ioPath = canonical
    if (platform === 'linux' || platform === 'wsl') {
      let procTarget: string | null = null
      try {
        procTarget = await readlink(`/proc/self/fd/${handle.fd}`)
      } catch {
        procTarget = null
      }
      if (procTarget !== null) {
        if (procTarget !== canonical) throw readRefusal(filePath)
        ioPath = `/proc/${process.pid}/fd/${handle.fd}`
      }
    }
    if (ioPath === canonical) {
      for (const hop of collectSymlinkHops(filePath)) {
        if (!hopsOk.has(hop)) throw readRefusal(filePath)
      }
    }
    return {
      canonicalPath: canonical,
      ioPath,
      handle,
      ...(polledPipe ? { polledPipe: true } : {}),
      close: () => handle.close(),
    }
  } catch (err) {
    await handle.close().catch(() => {})
    throw err
  }
}

export type ApprovedWrite = {
  ioPath: string
  canonicalPath: string
  recheckBeforeWrite: () => Promise<void>
  close: () => Promise<void>
}

export type ApprovedWriteOpts = {
  createParents?: boolean
  leaf?: 'replace'
}

/**
 * densable `DH` @182187516 — create parents if asked, refuse a swapped parent
 * symlink (`I`), O_NOFOLLOW while creating children. `for(;;)` walks dirname
 * of the user path, then uses `/proc/self/fd/${fd}` as a stable handle.
 * That is not an ancestor walk of the fd path. `Z`/`e6` ABSENT — no
 * `readExisting`, mkdir errors rethrow.
 */
export async function openApprovedWrite(
  filePath: string,
  approved: ReadonlySet<string>,
  opts?: ApprovedWriteOpts,
): Promise<ApprovedWrite> {
  const hopsOk = new Set(approved)
  const leaf = basename(filePath)
  const platform = getPlatform()

  const recheck = (): void => {
    const hops =
      opts?.leaf === 'replace'
        ? collectSymlinkHops(dirname(filePath)).map(p => join(p, leaf))
        : collectSymlinkHops(filePath)
    for (const hop of hops) {
      if (!hopsOk.has(hop)) throw writeRefusal(filePath)
    }
  }
  recheck()

  const parentApproved = (dir: string): boolean => hopsOk.has(join(dir, leaf))
  const requireCanonical = (dir: string): string => {
    const got = safeResolvePath(getFsImplementation(), dir)
    if (!got.isCanonical) throw writeRefusal(filePath)
    return got.resolvedPath
  }
  const canonicalOrSelf = (dir: string): string => {
    const got = safeResolvePath(getFsImplementation(), dir)
    return got.isCanonical ? got.resolvedPath : dir
  }

  if (
    isNetworkSpecialPath(filePath, platform) &&
    platform !== 'linux' &&
    platform !== 'wsl'
  ) {
    const assertParentOpenable = async (start: string): Promise<void> => {
      if (platform !== 'macos') return
      for (let cur = start; ; cur = dirname(cur)) {
        try {
          await (
            await openMaybeFollow(
              cur,
              constants.O_RDONLY | (constants.O_DIRECTORY ?? 0),
              platform,
            )
          ).close()
          return
        } catch (err) {
          const code = getErrnoCode(err)
          if (code === 'ELOOP') throw writeRefusal(filePath)
          if (code !== 'ENOENT' || dirname(cur) === cur) throw err
        }
      }
    }
    await assertParentOpenable(dirname(filePath))
    if (opts?.createParents) {
      await getFsImplementation().mkdir(dirname(filePath))
      await assertParentOpenable(dirname(filePath))
    }
    const recheckBeforeWrite = async (): Promise<void> => {
      recheck()
      if (platform !== 'macos') return
      try {
        await (
          await openMaybeFollow(
            dirname(filePath),
            constants.O_RDONLY | (constants.O_DIRECTORY ?? 0),
            platform,
          )
        ).close()
      } catch (err) {
        throw getErrnoCode(err) === 'ELOOP' ? writeRefusal(filePath) : err
      }
    }
    return {
      ioPath: filePath,
      canonicalPath: filePath,
      recheckBeforeWrite,
      close: async () => {},
    }
  }

  const assertLeafNotSymlink = async (targetPath: string): Promise<void> => {
    let isLink = false
    try {
      const st = await fsPromises.lstat(targetPath)
      isLink = st.isSymbolicLink()
    } catch (err) {
      if (getErrnoCode(err) !== 'ENOENT') {
        throw err
      }
    }
    if (isLink) {
      throw new SymlinkResolutionChangedError(
        refusingSymlinkLeafWriteMessage(filePath),
      )
    }
  }

  const assertLeafApprovedForReplace = async (
    targetPath: string,
    expectedCanonicalLeaf: string,
  ): Promise<void> => {
    let isLink = false
    try {
      const st = await fsPromises.lstat(targetPath)
      isLink = st.isSymbolicLink()
    } catch (err) {
      if (getErrnoCode(err) !== 'ENOENT') {
        throw err
      }
    }
    if (!isLink) return
    const fsImpl = getFsImplementation()
    let cur = targetPath
    const visited = new Set<string>()
    let linkHops = 0
    for (; linkHops < 64; linkHops++) {
      if (visited.has(cur)) {
        throw new SymlinkResolutionChangedError(
          refusingSymlinkLeafWriteMessage(filePath),
        )
      }
      visited.add(cur)
      let rawTarget: string
      try {
        rawTarget = await readlink(cur)
      } catch (err) {
        if (linkHops > 0 && getErrnoCode(err) === 'EINVAL') break
        throw new SymlinkResolutionChangedError(
          refusingSymlinkLeafWriteMessage(filePath),
        )
      }
      const baseDir = cur.startsWith('/proc/self/fd/')
        ? dirname(expectedCanonicalLeaf)
        : dirname(cur)
      const next = isAbsolute(rawTarget)
        ? rawTarget
        : resolve(baseDir, rawTarget)
      if (!pathIsApproved(hopsOk, next) || next === expectedCanonicalLeaf) {
        throw new SymlinkResolutionChangedError(
          refusingSymlinkLeafWriteMessage(filePath),
        )
      }
      cur = next
    }
    if (linkHops === 0 || linkHops >= 64) {
      throw new SymlinkResolutionChangedError(
        refusingSymlinkLeafWriteMessage(filePath),
      )
    }
    const resolved = safeResolvePath(fsImpl, cur)
    if (
      !resolved.isCanonical ||
      !pathIsApproved(hopsOk, resolved.resolvedPath) ||
      resolved.resolvedPath === expectedCanonicalLeaf
    ) {
      throw new SymlinkResolutionChangedError(
        refusingSymlinkLeafWriteMessage(filePath),
      )
    }
    try {
      const targetStat = await fsPromises.lstat(resolved.resolvedPath)
      if (targetStat.isSymbolicLink() || targetStat.isDirectory()) {
        throw new SymlinkResolutionChangedError(
          refusingSymlinkLeafWriteMessage(filePath),
        )
      }
    } catch (err) {
      if (err instanceof SymlinkResolutionChangedError) throw err
      if (getErrnoCode(err) !== 'ENOENT') throw err
      for (const anc of pathAncestors(dirname(expectedCanonicalLeaf))) {
        if (resolved.resolvedPath === anc) {
          throw new SymlinkResolutionChangedError(
            refusingSymlinkLeafWriteMessage(filePath),
          )
        }
      }
    }
  }

  const openViaPath = async (): Promise<ApprovedWrite> => {
    if (opts?.createParents) {
      await getFsImplementation().mkdir(dirname(filePath))
      recheck()
    }
    const parent = safeResolvePath(getFsImplementation(), dirname(filePath))
    if (
      !parent.isCanonical &&
      !(
        parent.isSymlink &&
        parentApproved(parent.resolvedPath) &&
        isNetworkSpecialPath(join(parent.resolvedPath, leaf), platform)
      )
    ) {
      if (!parent.isSymlink) await fsPromises.lstat(dirname(filePath))
      throw writeRefusal(filePath)
    }
    const resolvedParent = parent.resolvedPath
    if (!parentApproved(resolvedParent)) throw writeRefusal(filePath)
    const canonicalPath = join(resolvedParent, leaf)
    if (opts?.leaf !== 'replace') {
      await assertLeafNotSymlink(filePath)
    } else {
      await assertLeafApprovedForReplace(filePath, canonicalPath)
    }
    return {
      ioPath: filePath,
      canonicalPath,
      recheckBeforeWrite: async () => {
        recheck()
        if (opts?.leaf !== 'replace') {
          await assertLeafNotSymlink(filePath)
        } else {
          await assertLeafApprovedForReplace(filePath, canonicalPath)
        }
      },
      close: async () => {},
    }
  }

  if (platform === 'windows') return openViaPath()

  const dirFlags =
    platform === 'linux' || platform === 'wsl'
      ? LINUX_O_PATH | (constants.O_DIRECTORY ?? 0)
      : constants.O_RDONLY | (constants.O_DIRECTORY ?? 0)
  let cursor = dirname(filePath)
  const missing: string[] = []
  let dirHandle: FileHandle
  let openAt = ''
  for (;;) {
    try {
      openAt = platform === 'macos' ? canonicalOrSelf(cursor) : cursor
      dirHandle = await openMaybeFollow(openAt, dirFlags, platform)
      break
    } catch (err) {
      const code = getErrnoCode(err)
      const parent = dirname(cursor)
      const macosFollowedLink =
        code === 'ELOOP' &&
        platform === 'macos' &&
        openAt === cursor &&
        !safeResolvePath(getFsImplementation(), cursor).isCanonical
      if (code === 'ELOOP' && !macosFollowedLink) {
        const fileParent = safeResolvePath(
          getFsImplementation(),
          dirname(filePath),
        )
        if (
          !fileParent.isCanonical &&
          fileParent.isSymlink &&
          parentApproved(fileParent.resolvedPath) &&
          isNetworkSpecialPath(join(fileParent.resolvedPath, leaf), platform)
        ) {
          return openViaPath()
        }
        throw writeRefusal(filePath)
      }
      if (macosFollowedLink && !opts?.createParents) {
        const chain = [basename(cursor)]
        for (let cur = parent; ; cur = dirname(cur)) {
          const got = safeResolvePath(getFsImplementation(), cur)
          if (got.isCanonical) {
            await fsPromises.lstat(join(got.resolvedPath, chain[0]!))
            break
          }
          if (dirname(cur) === cur) break
          chain.unshift(basename(cur))
        }
        throw writeRefusal(filePath)
      }
      if (
        (code === 'ENOENT' || macosFollowedLink) &&
        opts?.createParents &&
        parent !== cursor
      ) {
        missing.unshift(basename(cursor))
        cursor = parent
        continue
      }
      throw err
    }
  }

  try {
    let viaProc = false
    const dirOf = async (
      handle: FileHandle,
      pathForJo: string,
    ): Promise<string> => {
      if (platform === 'linux' || platform === 'wsl') {
        try {
          const target = await readlink(`/proc/self/fd/${handle.fd}`)
          viaProc = true
          return target
        } catch {
          // fall through to Jo
        }
      }
      return requireCanonical(pathForJo)
    }
    let resolvedDir = await dirOf(dirHandle, cursor)
    const landing = join(resolvedDir, ...missing)
    if (!parentApproved(landing)) {
      if (missing.length === 0 && opts?.leaf !== 'replace') {
        const leafPath = join(
          viaProc ? `/proc/self/fd/${dirHandle.fd}` : resolvedDir,
          leaf,
        )
        await assertLeafNotSymlink(leafPath)
      }
      throw writeRefusal(filePath)
    }
    for (const segment of missing) {
      const from = viaProc ? `/proc/self/fd/${dirHandle.fd}` : resolvedDir
      let mkdirErr: unknown = null
      try {
        await fsPromises.mkdir(join(from, segment))
      } catch (err) {
        mkdirErr = err
        if (getErrnoCode(err) !== 'EEXIST') throw err
      }
      let child: FileHandle
      try {
        child = await openMaybeFollow(
          join(from, segment),
          dirFlags | (constants.O_NOFOLLOW ?? 0),
          platform,
        )
      } catch (err) {
        const code = getErrnoCode(err)
        if (code === 'ELOOP' || code === 'ENOTDIR') throw writeRefusal(filePath)
        throw code === 'ENOENT' && mkdirErr !== null ? mkdirErr : err
      }
      await dirHandle.close()
      dirHandle = child
      const expected = join(resolvedDir, segment)
      resolvedDir = await dirOf(dirHandle, expected)
      if (resolvedDir !== expected) throw writeRefusal(filePath)
    }
    const canonicalLeaf = join(landing, leaf)
    const leafPath = join(
      viaProc ? `/proc/self/fd/${dirHandle.fd}` : resolvedDir,
      leaf,
    )
    if (opts?.leaf !== 'replace') {
      await assertLeafNotSymlink(leafPath)
    } else {
      await assertLeafApprovedForReplace(leafPath, canonicalLeaf)
    }
    if (!viaProc) {
      recheck()
      const held = dirHandle
      const ioPath = canonicalLeaf
      return {
        ioPath,
        canonicalPath: ioPath,
        recheckBeforeWrite: async () => {
          recheck()
          if (opts?.leaf !== 'replace') {
            await assertLeafNotSymlink(ioPath)
          } else {
            await assertLeafApprovedForReplace(ioPath, canonicalLeaf)
          }
        },
        close: () => held.close(),
      }
    }
    const held = dirHandle
    const ioPath = `/proc/self/fd/${held.fd}/${leaf}`
    return {
      ioPath,
      canonicalPath: canonicalLeaf,
      recheckBeforeWrite: async () => {
        if (opts?.leaf !== 'replace') {
          await assertLeafNotSymlink(ioPath)
        } else {
          await assertLeafApprovedForReplace(ioPath, canonicalLeaf)
        }
      },
      close: () => held.close(),
    }
  } catch (err) {
    await dirHandle.close().catch(() => {})
    throw err
  }
}

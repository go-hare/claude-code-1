/**
 * Official 2.1.337 (`chunk-bs7rts7m.js@2806,4873` + `chunk-2jst2xv7.js@11818`):
 * Path pinning for programs Claude Code launches (`git`, `bwrap`, `socat`, etc.)
 * to protect against PATH hijacking, plus the `claude accept-program [path]`
 * handler to explicitly accept a newly installed binary path.
 */
import { createHash } from 'crypto'
import { constants as fsConstants } from 'fs'
import { access, readdir, realpath, stat } from 'fs/promises'
import { availableParallelism } from 'os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'path'
import {
  type GlobalConfig,
  getGlobalConfig,
  saveGlobalConfig,
} from './config.js'
import { logForDebugging } from './debug.js'
import { isEnvTruthy } from './envUtils.js'
import { getErrnoCode, isENOENT } from './errors.js'
import { getPlatform, type Platform } from './platform.js'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'
import { getSettingsForSource } from './settings/settings.js'

/** Official 2.1.337 `Y` list of programs eligible for PATH pinning. */
export const STORED_PROGRAM_NAMES: readonly string[] = [
  'bwrap socat sh bash zsh pwsh git gh glab ssh scp tmux rg jq',
  'awk cat env grep gzip head id killall ls ps sed tar unzip',
  'node npm bun uv pipx java keytool certutil aws gcloud pdfinfo pdftoppm pdftotext',
  'brew dpkg rpm pacman apk code cursor windsurf powershell.exe wslpath',
  'defaults launchctl mdfind open osascript pbcopy pbpaste security',
  'notify-send systemctl wl-copy wl-paste xclip xsel xdg-mime xdg-open',
].flatMap(group => group.split(' '))

const STORED_PROGRAM_SET = new Set<string>(STORED_PROGRAM_NAMES)

/** Official 2.1.337 `M` system directories trusted without prompting. */
export const SYSTEM_TRUSTED_BIN_DIRS: readonly string[] = [
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
]

const SYSTEM_TRUSTED_DIR_SET = new Set<string>(SYSTEM_TRUSTED_BIN_DIRS)

const PROBE_TIMEOUT_MS = 500

export type StoredProgramNotice = {
  text: string
  seenKey?: string
  found: string
}

export type StoredProgramsByPlatform = Partial<
  Record<string, Record<string, string | null>>
>

type GlobalConfigWithStoredPrograms = GlobalConfig & {
  storedPrograms?: StoredProgramsByPlatform
}

type StoredProgramsHostState = {
  /** Official `z8`: resolved pinned executable path per program name. */
  resolvedPrograms: Map<string, string | null>
  /** Official `oPo`: realpath target per pinned executable path. */
  resolvedTargets: Map<string, string>
  /** Official `K`: fallback system paths for sandbox binaries (`bwrap`/`socat`). */
  sandboxFallbacks: Map<string, string>
  /** Official `rPo`: pinned paths that failed runtime/executability verification. */
  failedPaths: Set<string>
  /** Official `yko`: pending user-facing notices for newly shadowing binaries on PATH. */
  notices: Map<string, StoredProgramNotice>
}

const storedProgramsSlot = new HostSlot<StoredProgramsHostState>(() => ({
  resolvedPrograms: new Map(),
  resolvedTargets: new Map(),
  sandboxFallbacks: new Map(),
  failedPaths: new Set(),
  notices: new Map(),
}))

function getHostState(): StoredProgramsHostState {
  return storedProgramsSlot.of(getBootstrapSessionHost())
}

export function resetStoredProgramsStateForTests(): void {
  const state = getHostState()
  state.resolvedPrograms.clear()
  state.resolvedTargets.clear()
  state.sandboxFallbacks.clear()
  state.failedPaths.clear()
  state.notices.clear()
}

/** Official `$hs`: SHA-256 digest of notice lines for deduplication. */
export function hashProgramNotices(lines: readonly string[]): string {
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

function targetKey(programName: string): string {
  return `${programName} target`
}

function getExcludedPrograms(platform: Platform): Set<string> {
  const excluded = new Set<string>()
  if (isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)) {
    excluded.add('gh')
  }
  if (platform === 'macos') {
    excluded.add('bwrap')
    excluded.add('socat')
  }
  return excluded
}

function getManagedSandboxBinaryOverride(
  programName: 'bwrap' | 'socat',
): string | undefined {
  const policy = getSettingsForSource('policySettings')
  if (programName === 'bwrap') {
    return policy?.sandbox?.bwrapPath
  }
  return policy?.sandbox?.socatPath
}

export type StoredProgramSupportOptions = {
  platform?: Platform
  bwrapPath?: string
  socatPath?: string
}

/**
 * Official `aKd`: whether Claude Code pins/accepts a stored path for
 * `programName` on the current platform.
 */
export function isStoredProgramSupported(
  programName: string,
  opts?: StoredProgramSupportOptions,
): boolean {
  const platform = opts?.platform ?? getPlatform()
  if (platform === 'windows') {
    return false
  }
  if (!STORED_PROGRAM_SET.has(programName)) {
    return false
  }
  if (getExcludedPrograms(platform).has(programName)) {
    return false
  }
  if (
    programName === 'bwrap' &&
    (opts?.bwrapPath ?? getManagedSandboxBinaryOverride('bwrap')) !== undefined
  ) {
    return false
  }
  if (
    programName === 'socat' &&
    (opts?.socatPath ?? getManagedSandboxBinaryOverride('socat')) !== undefined
  ) {
    return false
  }
  return true
}

export function getStoredProgramPath(
  programName: string,
): string | null | undefined {
  return getHostState().resolvedPrograms.get(programName)
}

export function getStoredProgramTarget(
  programPath: string,
): string | undefined {
  return getHostState().resolvedTargets.get(programPath)
}

export function recordStoredProgramNotice(
  programName: string,
  notice: StoredProgramNotice,
): void {
  getHostState().notices.set(programName, notice)
}

/**
 * Official `iKd`: group pending PATH change notices for display.
 */
export function getPendingProgramNotices(): StoredProgramNotice[] {
  const values = [...getHostState().notices.values()]
  if (values.length === 0) return []
  const byNoSeenKey = new Map<boolean, StoredProgramNotice[]>()
  for (const notice of values) {
    const key = notice.seenKey === undefined
    const group = byNoSeenKey.get(key)
    if (group) {
      group.push(notice)
    } else {
      byNoSeenKey.set(key, [notice])
    }
  }
  const out: StoredProgramNotice[] = []
  for (const [isImmediate, group] of byNoSeenKey) {
    if (group.length === 1) {
      out.push(group[0]!)
      continue
    }
    const byDir = new Map<string, string[]>()
    for (const found of group.map(item => item.found).sort()) {
      const dir = dirname(found)
      const list = byDir.get(dir)
      if (list) {
        list.push(basename(found))
      } else {
        byDir.set(dir, [basename(found)])
      }
    }
    const summary = [...byDir.entries()]
      .map(([dir, names]) => `${names.join(', ')} in ${dir}`)
      .join('; ')
    const text = isImmediate
      ? `Claude Code now runs these outside the sandbox: ${summary}. Delete any that you didn't install there.`
      : `PATH now finds ${summary}. Claude Code mostly avoids these copies, in case a command put them there, but some can still run. Delete any that you didn't install. To accept the rest, run claude accept-program to see how.`
    out.push({
      text,
      seenKey: isImmediate ? undefined : hashProgramNotices([text]),
      found: group[0]!.found,
    })
  }
  return out
}

async function isExecutableRegularFile(filePath: string): Promise<boolean> {
  if (!isAbsolute(filePath)) return false
  try {
    await access(filePath, fsConstants.X_OK)
    const info = await stat(filePath)
    return info.isFile()
  } catch {
    return false
  }
}

async function probeBinaryStatus(
  filePath: string,
): Promise<'runs' | 'cannotRun' | 'gone'> {
  if (await isExecutableRegularFile(filePath)) {
    return 'runs'
  }
  try {
    const info = await stat(filePath)
    return info.isFile() ? 'cannotRun' : 'gone'
  } catch (err) {
    const code = getErrnoCode(err)
    if (isENOENT(err) || code === 'ELOOP' || code === 'ENAMETOOLONG') {
      return 'gone'
    }
    return 'cannotRun'
  }
}

function shellQuoteArg(arg: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) {
    return arg
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>(resolveTimer => {
        timer = setTimeout(() => resolveTimer(undefined), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

function createConcurrencyLimiter(limit: number) {
  let available = Math.max(1, limit)
  const queue: Array<() => void> = []
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (available > 0) {
      available--
    } else {
      await new Promise<void>(resolveSlot => queue.push(resolveSlot))
    }
    try {
      return await fn()
    } finally {
      const next = queue.shift()
      if (next) {
        next()
      } else {
        available++
      }
    }
  }
}

type PathDirProbe = {
  dir: string
  holds: (name: string) => Promise<boolean>
}

function createPathDirProbe(
  dir: string,
  limit: ReturnType<typeof createConcurrencyLimiter>,
  timeoutMs: number,
): PathDirProbe {
  const deadline = performance.now() + timeoutMs
  const listingPromise: Promise<Set<string> | null> = limit(async () => {
    if (performance.now() > deadline) {
      return null
    }
    try {
      const entries = await readdir(dir)
      if (entries.some(entry => /[^ -~]/.test(entry))) {
        return null
      }
      return new Set(entries.map(entry => entry.toLowerCase()))
    } catch (err) {
      return isENOENT(err) ? new Set<string>() : null
    }
  })

  return {
    dir,
    holds: async (name: string): Promise<boolean> => {
      const listing = await listingPromise
      if (listing !== null) {
        return listing.has(name.toLowerCase())
          ? isExecutableRegularFile(join(dir, name))
          : false
      }
      if (performance.now() > deadline) {
        return false
      }
      return isExecutableRegularFile(join(dir, name))
    },
  }
}

function readStoredProgramsMap(
  platform: Platform,
  override?: Record<string, string | null>,
): Record<string, string | null> | undefined {
  if (override !== undefined) {
    return override
  }
  const cfg = getGlobalConfig() as GlobalConfigWithStoredPrograms
  return cfg.storedPrograms?.[platform]
}

function persistStoredProgramUpdates(
  updates: Record<string, string | null>,
  platform: Platform,
  persistFn?: (
    updates: Record<string, string | null>,
    platform: Platform,
  ) => boolean,
): boolean {
  if (persistFn) {
    return persistFn(updates, platform)
  }
  try {
    saveGlobalConfig(current => {
      const typed = current as GlobalConfigWithStoredPrograms
      const existingForPlatform = typed.storedPrograms?.[platform] ?? {}
      const nextForPlatform: Record<string, string | null> = {
        ...existingForPlatform,
        ...updates,
      }
      const nextConfig: GlobalConfigWithStoredPrograms = {
        ...typed,
        storedPrograms: {
          ...typed.storedPrograms,
          [platform]: nextForPlatform,
        },
      }
      return nextConfig
    })
    return true
  } catch (err) {
    logForDebugging(
      `[storedPrograms] failed to persist storedPrograms: ${err instanceof Error ? err.message : String(err)}`,
      { level: 'warn' },
    )
    return false
  }
}

export type ResolveStoredProgramsOptions = {
  platform?: Platform
  pathEnv?: string
  programs?: readonly string[]
  stored?: Record<string, string | null>
  persist?: (
    updates: Record<string, string | null>,
    platform: Platform,
  ) => boolean
  timeoutMs?: number
}

/**
 * Official 2.1.337 `Uhs`: resolve PATH against pinned `storedPrograms`,
 * keep previously pinned binaries when PATH introduces shadowing copies
 * outside system bin dirs, record user notices, and persist new pins.
 */
export async function resolveAndPinStoredPrograms(
  opts?: ResolveStoredProgramsOptions,
): Promise<{
  resolved: Map<string, string | null>
  notices: Map<string, StoredProgramNotice>
  updates: Record<string, string | null>
}> {
  const platform = opts?.platform ?? getPlatform()
  const state = getHostState()
  if (platform === 'windows') {
    return {
      resolved: state.resolvedPrograms,
      notices: state.notices,
      updates: {},
    }
  }

  state.sandboxFallbacks.clear()
  const rawPath = opts?.pathEnv ?? process.env.PATH ?? ''
  const pathEntries = (rawPath || '/usr/bin:/bin')
    .split(delimiter)
    .filter(Boolean)
  const timeoutMs = opts?.timeoutMs ?? PROBE_TIMEOUT_MS
  const limiter = createConcurrencyLimiter(
    Math.max(1, availableParallelism() >> 1),
  )
  const dirProbes = pathEntries.map(dir =>
    createPathDirProbe(dir, limiter, timeoutMs),
  )
  const allSystemDirs = dirProbes.every(({ dir }) =>
    SYSTEM_TRUSTED_DIR_SET.has(dirname(join(dir, 'any'))),
  )
  const excluded = getExcludedPrograms(platform)
  const stored = readStoredProgramsMap(platform, opts?.stored)
  const updates: Record<string, string | null> = {}
  const programs = (opts?.programs ?? STORED_PROGRAM_NAMES).filter(
    name => !excluded.has(name),
  )

  await Promise.all(
    programs.map(async programName => {
      const savedPathRaw = stored?.[programName]
      const savedPath =
        typeof savedPathRaw === 'string' && isAbsolute(savedPathRaw)
          ? savedPathRaw
          : null
      const savedTargetKey = targetKey(programName)
      const savedTargetRaw = stored?.[savedTargetKey]
      if (
        savedPath !== null &&
        typeof savedTargetRaw === 'string' &&
        isAbsolute(savedTargetRaw)
      ) {
        state.resolvedTargets.set(savedPath, savedTargetRaw)
      }

      const isSandboxBin = programName === 'bwrap' || programName === 'socat'
      const hadSandboxPin =
        isSandboxBin && stored !== undefined && savedPathRaw !== null

      let fallbackPath: string | null = null
      if (isSandboxBin) {
        const managedOverride = getManagedSandboxBinaryOverride(programName)
        if (
          managedOverride !== undefined &&
          (await isExecutableRegularFile(managedOverride))
        ) {
          fallbackPath = managedOverride
        } else {
          for (const dir of pathEntries) {
            const candidate = join(dir, programName)
            if (
              SYSTEM_TRUSTED_DIR_SET.has(dirname(candidate)) &&
              (await isExecutableRegularFile(candidate))
            ) {
              fallbackPath = candidate
              break
            }
          }
        }
        if (fallbackPath !== null) {
          state.sandboxFallbacks.set(programName, fallbackPath)
        }
      }

      const probeResult = await withTimeout(
        (async () => {
          const status =
            isSandboxBin && savedPath !== null
              ? await probeBinaryStatus(savedPath)
              : 'runs'
          const savedReal =
            savedPath === null || status === 'gone'
              ? null
              : await realpath(savedPath).catch(err =>
                  isENOENT(err) ? null : undefined,
                )
          const cannotRun = status === 'cannotRun' && savedReal !== null
          const kept =
            savedReal === null || cannotRun
              ? stored === undefined
                ? null
                : fallbackPath
              : savedPath
          const keptTarget =
            savedReal === null || cannotRun
              ? fallbackPath
                ? await realpath(fallbackPath).catch(() => undefined)
                : undefined
              : savedReal
          for (const { dir, holds } of dirProbes) {
            const candidate = join(dir, programName)
            if (await holds(programName)) {
              const candidateReal = await realpath(candidate).catch(
                () => undefined,
              )
              const matchesKept =
                kept !== null &&
                (keptTarget ?? kept) === (candidateReal ?? candidate)
              return {
                kept,
                found: matchesKept ? kept : candidate,
                target: kept === null ? candidateReal : keptTarget,
                cannotRun,
              }
            }
          }
          return {
            kept,
            found: null as string | null,
            target: keptTarget,
            cannotRun,
          }
        })(),
        timeoutMs,
      )

      if (probeResult === undefined) {
        const fallback = savedPath ?? fallbackPath
        if (isSandboxBin ? fallback !== null : savedPathRaw !== undefined) {
          state.resolvedPrograms.set(programName, fallback)
        }
        return
      }

      const { kept, found, target, cannotRun } = probeResult
      const chosen = kept ?? (hadSandboxPin ? null : found) ?? fallbackPath
      state.resolvedPrograms.set(programName, chosen)
      if (savedPath !== null && cannotRun) {
        state.failedPaths.add(savedPath)
      }

      const nextPersisted = cannotRun
        ? savedPath
        : allSystemDirs && !isSandboxBin
          ? kept
          : chosen
      if (
        nextPersisted !== savedPathRaw &&
        !(hadSandboxPin && nextPersisted === null) &&
        !(allSystemDirs && savedPathRaw === undefined)
      ) {
        updates[programName] = nextPersisted
      }
      if (chosen !== null && target) {
        state.resolvedTargets.set(chosen, target)
        const nextTarget =
          target === chosen || SYSTEM_TRUSTED_DIR_SET.has(dirname(chosen))
            ? null
            : target
        if (
          nextPersisted === chosen &&
          nextTarget !== (savedTargetRaw ?? null) &&
          !(allSystemDirs && savedPathRaw === undefined)
        ) {
          updates[savedTargetKey] = nextTarget
        }
      }

      if (
        (savedPathRaw !== undefined || hadSandboxPin) &&
        found !== null &&
        found !== kept &&
        !SYSTEM_TRUSTED_DIR_SET.has(dirname(found))
      ) {
        const message =
          chosen === found
            ? `Claude Code now runs ${programName} from ${found}, outside the sandbox. If you didn't install it there, delete it.`
            : `PATH now finds ${programName} at ${found}. Claude Code ${chosen === null ? "won't run it yet" : `mostly keeps running ${chosen}`}, in case a command put it there. If you installed it, run claude accept-program ${shellQuoteArg(found)} and restart. If not, delete it.`
        logForDebugging(message, { level: 'warn' })
        state.notices.set(programName, {
          text: message,
          seenKey: chosen === found ? undefined : hashProgramNotices([message]),
          found,
        })
      }
    }),
  )

  if (Object.keys(updates).length > 0) {
    persistStoredProgramUpdates(updates, platform, opts?.persist)
  }

  return {
    resolved: state.resolvedPrograms,
    notices: state.notices,
    updates,
  }
}

export type AcceptProgramOptions = StoredProgramSupportOptions & {
  persist?: (
    updates: Record<string, string | null>,
    platform: Platform,
  ) => boolean
}

/**
 * Official 2.1.337 `lKd`: validate and pin an absolute normalized executable
 * path for a supported stored program.
 */
export async function acceptStoredProgramPath(
  programPath: string,
  opts?: AcceptProgramOptions,
): Promise<boolean> {
  const name = basename(programPath)
  if (!STORED_PROGRAM_SET.has(name)) {
    return false
  }
  const normalized = resolve(programPath)
  if (programPath !== normalized) {
    return false
  }
  if (!(await isExecutableRegularFile(programPath))) {
    return false
  }
  const platform = opts?.platform ?? getPlatform()
  const resolvedTarget = await realpath(programPath).catch(() => null)
  const updates: Record<string, string | null> = {
    [name]: programPath,
    [targetKey(name)]: resolvedTarget,
  }
  const saved = persistStoredProgramUpdates(updates, platform, opts?.persist)
  if (!saved) {
    return false
  }
  const state = getHostState()
  state.resolvedPrograms.set(name, programPath)
  if (resolvedTarget !== null) {
    state.resolvedTargets.set(programPath, resolvedTarget)
  }
  state.notices.delete(name)
  return true
}

/**
 * Official 2.1.337 `pi` (`claude accept-program [path]` handler):
 * - No path: list pending PATH change notices or `"Nothing to accept."`
 * - Unsupported program on current system: clear explanation with `ok: false`
 * - Valid executable path: pin in config and report restart guidance
 */
export async function runAcceptProgramCommand(
  programPath: string | undefined,
  opts?: AcceptProgramOptions,
): Promise<{ ok: boolean; text: string }> {
  if (programPath === undefined) {
    const noticeLines = [...getHostState().notices.values()].map(
      notice => notice.text,
    )
    return {
      ok: true,
      text: noticeLines.join('\n') || 'Nothing to accept.',
    }
  }
  const programName = basename(programPath)
  if (!isStoredProgramSupported(programName, opts)) {
    return {
      ok: false,
      text: `Nothing was saved: on this system Claude Code doesn't use a saved path for ${programName}.`,
    }
  }
  const accepted = await acceptStoredProgramPath(programPath, opts)
  if (accepted) {
    return {
      ok: true,
      text: `Claude Code will run ${programPath} after a restart.`,
    }
  }
  return {
    ok: false,
    text: `Couldn't accept "${programPath}". Give the full path of an installed program that Claude Code starts itself, such as /usr/bin/git, and run this in your own terminal.`,
  }
}

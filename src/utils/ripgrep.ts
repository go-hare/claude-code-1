import type { ChildProcess, ExecFileException } from 'child_process'
import { execFile, spawn, spawnSync } from 'child_process'
import { existsSync } from 'fs'
import { homedir } from 'os'
import * as path from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import { isInterruptAbortReason } from './abortController.js'
import { isInBundledMode } from './bundledMode.js'
import { registerCleanup } from './cleanupRegistry.js'
import { logForDebugging } from './debug.js'
import { distRoot } from './distRoot.js'
import { isEnvDefinedFalsy, parsePositiveEnvInt } from './envUtils.js'
import {
  getErrnoCode,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from './errors.js'
import { execFileNoThrow } from './execFileNoThrow.js'
import { findExecutable } from './findExecutable.js'
import { logError } from './log.js'
import { getPlatform } from './platform.js'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'
import { countCharInString, truncateCodeUnitsSafe } from './stringUtils.js'
import { internalToolSubprocessEnv } from './subprocessEnv.js'

import { resolveGlobTimeoutSeconds } from './residualFinalEnvGates.js'
type HostMemoized<Args extends unknown[], Result> = ((
  ...args: Args
) => Result) & {
  cache: Map<unknown, Result>
}

function memoizePerHost<Args extends unknown[], Result, Key = Args[0]>(
  fn: (...args: Args) => Result,
  resolver?: (...args: Args) => Key,
): HostMemoized<Args, Result> {
  const slot = new HostSlot<{ cache: Map<unknown, Result> }>(() => ({
    cache: new Map<unknown, Result>(),
  }))
  const memoized = (...args: Args): Result => {
    const key = resolver ? resolver(...args) : args[0]
    const cache = slot.of(getBootstrapSessionHost()).cache
    if (cache.has(key)) {
      return cache.get(key) as Result
    }
    const result = fn(...args)
    cache.set(key, result)
    return result
  }
  Object.defineProperty(memoized, 'cache', {
    get: () => slot.of(getBootstrapSessionHost()).cache,
    set: (next: Map<unknown, Result>) => {
      slot.of(getBootstrapSessionHost()).cache = next
    },
    configurable: true,
    enumerable: true,
  })
  return memoized as unknown as HostMemoized<Args, Result>
}

const __dirname = (() => {
  if (process.env.NODE_ENV === 'test') return path.resolve(distRoot)
  return distRoot
})()

type RipgrepConfig = {
  mode: 'system' | 'builtin' | 'embedded'
  command: string
  args: string[]
  argv0?: string
  note?: string
}

function getRipgrepPlatformDir(): string {
  return process.platform === 'win32'
    ? `${process.arch}-win32`
    : `${process.arch}-${process.platform}`
}

function getRipgrepBinaryName(): string {
  return process.platform === 'win32' ? 'rg.exe' : 'rg'
}

function getPlatformPackageSuffix(): string | undefined {
  if (process.platform === 'darwin') return `darwin-${process.arch}`
  if (process.platform === 'win32') return `win32-${process.arch}`
  if (process.platform === 'linux') return `linux-${process.arch}`
  return undefined
}

function getBuiltinRipgrepCandidates(): string[] {
  const platformDir = getRipgrepPlatformDir()
  const binaryName = getRipgrepBinaryName()
  const execDir = path.dirname(process.execPath)
  const packageRoot = path.dirname(execDir)
  const packageParent = path.dirname(packageRoot)
  const candidates = [
    path.resolve(distRoot, 'vendor', 'ripgrep', platformDir, binaryName),
    path.resolve(
      distRoot,
      'src',
      'utils',
      'vendor',
      'ripgrep',
      platformDir,
      binaryName,
    ),
    path.resolve(__dirname, 'vendor', 'ripgrep', platformDir, binaryName),
    path.resolve(execDir, 'vendor', 'ripgrep', platformDir, binaryName),
    path.resolve(packageRoot, 'vendor', 'ripgrep', platformDir, binaryName),
  ]
  const suffix = getPlatformPackageSuffix()

  if (suffix) {
    const platformPkgs =
      process.platform === 'linux'
        ? [`claude-code-${suffix}`, `claude-code-${suffix}-musl`]
        : [`claude-code-${suffix}`]
    for (const platformPkg of platformPkgs) {
      candidates.push(
        path.resolve(
          packageRoot,
          'node_modules',
          '@go-hare',
          platformPkg,
          'vendor',
          'ripgrep',
          platformDir,
          binaryName,
        ),
        path.resolve(
          packageParent,
          platformPkg,
          'vendor',
          'ripgrep',
          platformDir,
          binaryName,
        ),
        path.resolve(
          packageParent,
          '@go-hare',
          platformPkg,
          'vendor',
          'ripgrep',
          platformDir,
          binaryName,
        ),
      )
    }
  }

  return [...new Set(candidates)]
}

const embeddedRipgrepProbeCache = new Map<string, boolean>()

function hasEmbeddedRipgrep(executablePath: string): boolean {
  if (process.env.CLAUDE_CODE_EMBEDDED_RG === '1') return true
  if (process.env.CLAUDE_CODE_EMBEDDED_RG === '0') return false

  const cached = embeddedRipgrepProbeCache.get(executablePath)
  if (cached !== undefined) return cached

  if (!existsSync(executablePath)) {
    embeddedRipgrepProbeCache.set(executablePath, false)
    return false
  }

  try {
    const r = spawnSync(executablePath, ['--version'], {
      argv0: 'rg',
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      env: internalToolSubprocessEnv(),
    })
    const supported =
      r.status === 0 && /^ripgrep \d+\.\d+\.\d+/.test(r.stdout ?? '')
    embeddedRipgrepProbeCache.set(executablePath, supported)
    return supported
  } catch {
    embeddedRipgrepProbeCache.set(executablePath, false)
    return false
  }
}

export function resolveBundledRipgrep(
  builtinPaths: string[],
  platform: NodeJS.Platform = process.platform,
  executablePath: string = process.execPath,
  systemRgPath?: string | null,
): RipgrepConfig {
  if (platform !== 'win32' && hasEmbeddedRipgrep(executablePath)) {
    return {
      mode: 'embedded',
      command: executablePath,
      args: ['--no-config'],
      argv0: 'rg',
    }
  }

  return resolveBuiltinWithFallback(builtinPaths, systemRgPath, platform)
}

function readRipgrepVersion(command: string): string | null {
  try {
    const r = spawnSync(command, ['--version'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      env: internalToolSubprocessEnv(),
    })
    if (r.status !== 0) return null
    const match = (r.stdout ?? '').match(/^ripgrep (\d+\.\d+\.\d+)/)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

function isRipgrep14_1(version: string | null): boolean {
  return version !== null && version.startsWith('14.1.')
}

export const getRipgrepConfig = memoizePerHost((): RipgrepConfig => {
  const userWantsSystemRipgrep = isEnvDefinedFalsy(
    process.env.USE_BUILTIN_RIPGREP,
  )

  // Local gold pin: prefer already-installed ripgrep 14.1.x (SEA embed).
  // Do not download 14.1.1 — vendor 15 stays when 14.1 is absent.
  if (!userWantsSystemRipgrep) {
    const { cmd: goldSystem } = findExecutable('rg', [])
    if (goldSystem !== 'rg') {
      const ver = readRipgrepVersion('rg')
      if (isRipgrep14_1(ver)) {
        return {
          mode: 'system',
          command: 'rg',
          args: [],
          note: `local gold pin: system ripgrep ${ver}`,
        }
      }
    }
  }

  // Try system ripgrep if user wants it
  if (userWantsSystemRipgrep) {
    const { cmd: systemPath } = findExecutable('rg', [])
    if (systemPath !== 'rg') {
      // SECURITY: Use command name 'rg' instead of systemPath to prevent PATH hijacking
      // If we used systemPath, a malicious ./rg.exe in current directory could be executed
      // Using just 'rg' lets the OS resolve it safely with NoDefaultCurrentDirectoryInExePath protection
      return { mode: 'system', command: 'rg', args: [] }
    }
  }

  // Git Bash cannot reliably set argv[0] for a Windows Bun executable. Prefer
  // the packaged rg.exe there so an `rg` command cannot start a full Claude
  // process. Other bundled platforms retain Bun's embedded dispatch.
  if (isInBundledMode()) {
    return resolveBundledRipgrep(getBuiltinRipgrepCandidates())
  }

  return resolveBuiltinWithFallback(getBuiltinRipgrepCandidates())
})

/**
 * Pure function: decide what to do when the builtin rg binary may be missing.
 * Extracted so it can be tested without any module mocking.
 *
 * @param builtinPath  Path to the vendored rg binary.
 * @param systemRgPath  When omitted, calls `findExecutable('rg')` (production path).
 *                     Pass a string to force a specific system path, or `null` to
 *                     simulate "system rg not found".
 * @param platform     Override for `process.platform` (tests only).
 */
export function resolveBuiltinWithFallback(
  builtinPath: string | string[],
  systemRgPath?: string | null,
  platform?: string,
): {
  mode: 'system' | 'builtin'
  command: string
  args: string[]
  note?: string
} {
  const p = platform ?? process.platform
  const builtinPaths = Array.isArray(builtinPath) ? builtinPath : [builtinPath]

  // Builtin exists — use it, no note.
  const existingBuiltinPath = builtinPaths.find(path => existsSync(path))
  if (existingBuiltinPath) {
    return { mode: 'builtin', command: existingBuiltinPath, args: [] }
  }

  // Builtin missing — check system rg.
  // When systemRgPath is explicitly passed (including null), use it directly.
  // When undefined, call findExecutable (production path).
  const resolvedSystem =
    systemRgPath === undefined
      ? findExecutable('rg', []).cmd
      : (systemRgPath ?? 'rg')
  if (resolvedSystem !== 'rg') {
    return {
      mode: 'system',
      command: 'rg',
      args: [],
      note: `fallback: builtin rg unavailable on ${p}, using system rg`,
    }
  }

  // Neither available.
  return {
    mode: 'builtin',
    command: builtinPaths[0],
    args: [],
    note: `no ripgrep available on ${p}; install ripgrep via apt/pkg/brew`,
  }
}

export function ripgrepCommand(): {
  rgPath: string
  rgArgs: string[]
  argv0?: string
  mode: RipgrepConfig['mode']
} {
  const config = getRipgrepConfig()
  return {
    rgPath: config.command,
    rgArgs: config.args,
    argv0: config.argv0,
    mode: config.mode,
  }
}

export const RIPGREP_MAX_BUFFER_SIZE = 20_000_000 // 20MB; large monorepos can have 200k+ files
const MAX_BUFFER_SIZE = RIPGREP_MAX_BUFFER_SIZE

export function getGlobTimeoutMs(): number {
  const envSeconds =
    parsePositiveEnvInt(process.env.CLAUDE_CODE_GLOB_TIMEOUT_SECONDS) ?? 0
  if (envSeconds > 0) {
    return Math.min(envSeconds * 1000, 2_147_483_647)
  }
  return getPlatform() === 'wsl' ? 60_000 : 20_000
}

/**
 * Official 2.1.352 (#319): distinguish true thread-spawn EAGAIN (Docker/CI
 * process/thread limit, where rg cannot start searching) from per-file macOS
 * iCloud dataless / online-only file errors (`rg: <path>: Resource temporarily
 * unavailable (os error 35)`), which happen while rg finishes searching all
 * other files. Retrying a finished macOS search with `-j 1` wastes time and
 * can time out / lose the matches already found in stdout.
 */
export function isThreadSpawnEagainError(
  stderr: string,
  stdout: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  // If ripgrep already produced output, the search ran and found matches —
  // never discard them to retry single-threaded.
  if (stdout.trim().length > 0) {
    return false
  }
  const hasEagainText =
    stderr.includes('os error 11') ||
    stderr.includes('Resource temporarily unavailable')
  if (!hasEagainText) {
    return false
  }
  if (platform === 'darwin') {
    // On macOS, EAGAIN is os error 35 and is commonly emitted per-file for
    // online-only iCloud dataless files (`rg: <path>: Resource temporarily
    // unavailable (os error 35)`). Only retry if stderr actually indicates a
    // thread/process spawn failure rather than a per-file read error.
    if (stderr.includes('os error 35') && !/thread|rayon|spawn/i.test(stderr)) {
      return false
    }
    const lines = stderr
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
    if (
      lines.length > 0 &&
      lines.every(
        l =>
          /^rg: .+: Resource temporarily unavailable \(os error 35\)$/.test(
            l,
          ) || /^rg: .+: Operation timed out \(os error 60\)$/.test(l),
      )
    ) {
      return false
    }
  }
  return true
}

/**
 * Custom error class for ripgrep timeouts.
 * This allows callers to distinguish between "no matches" and "timed out".
 */
export class RipgrepTimeoutError extends Error {
  constructor(
    message: string,
    public readonly partialResults: string[],
  ) {
    super(message)
    this.name = 'RipgrepTimeoutError'
  }
}

/**
 * densable iaT — stderr prefixes that mean ripgrep rejected the input
 * (bad regex / glob / type / flag / compiled size) without searching.
 */
export const RIPGREP_INPUT_ERROR_RE =
  /^rg: (?:regex parse error|error parsing glob|unrecognized file type|error parsing flag|compiled regex exceeds size limit)/m

export type RipGrepOptions = {
  /** densable rejectOnInputError — throw RipgrepUsageError on exit 2 + iaT stderr. */
  rejectOnInputError?: boolean
  /** Official rejectOnPartial (#1570) — reject with RipgrepTimeoutError on partial/truncated/timed-out output. */
  rejectOnPartial?: boolean
  /** Optional spawn/exec cwd (densable f1e/qTm `cwd`). */
  cwd?: string
  /** Optional per-request timeout in ms (defaults to getRipgrepTimeoutMs()). */
  timeoutMs?: number
}

export function getRipgrepTimeoutMs(): number {
  const defaultTimeout = getPlatform() === 'wsl' ? 60_000 : 20_000
  let timeout = defaultTimeout
  try {
    const parsedSeconds = resolveGlobTimeoutSeconds()
    if (parsedSeconds !== null) timeout = parsedSeconds * 1000
  } catch {
    const parsedSeconds =
      parsePositiveEnvInt(process.env.CLAUDE_CODE_GLOB_TIMEOUT_SECONDS) ?? 0
    if (parsedSeconds > 0) timeout = parsedSeconds * 1000
  }
  return timeout
}

/**
 * densable YTm / RipgrepUsageError — fail fast when rg rejects the pattern/glob/type.
 * Extends TelemetrySafeError so toolExecution uses the vetted telemetryMessage.
 */
export class RipgrepUsageError extends TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  constructor(stderr: string) {
    super(
      `Search failed — ripgrep rejected the pattern, glob, or file type without searching:\n${truncateCodeUnitsSafe(stderr.trim(), 2000)}`,
      'ripgrep usage error (input rejected, stderr redacted)',
    )
    this.name = 'RipgrepUsageError'
  }
}

const DO_NOT_FALLBACK_SHELL =
  'Do not run a recursive search in the shell instead (for example grep -r, find or rg)'

const POSIX_EPERM = 1
const POSIX_ENOENT = 2
const POSIX_EIO = 5
const POSIX_EACCES = 13
const POSIX_ENOTDIR = 20
const WIN_ERROR_FILE_NOT_FOUND = 2
const WIN_ERROR_PATH_NOT_FOUND = 3
const WIN_ERROR_ACCESS_DENIED = 5
const PROC_SELF_FD_3 = '/proc/self/fd/3'
const DEFAULT_MAX_BUFFER_BYTES = 20 * 1024 * 1024

/**
 * SEA `RW` — ripgrep exited 2 because it could not read the target path
 * (permission denied, I/O error, etc.).
 */
export class RipgrepTargetUnreadableError extends TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  constructor(osError: number) {
    const isWindows = getPlatform() === 'windows'
    const isPermission = isWindows
      ? osError === WIN_ERROR_ACCESS_DENIED
      : osError === POSIX_EACCES || osError === POSIX_EPERM
    const reason = isPermission
      ? 'permission denied'
      : !isWindows && osError === POSIX_EIO
        ? 'input/output error'
        : !isWindows && osError === POSIX_ENOENT
          ? 'the file Claude Code opened was not passed to ripgrep'
          : 'an operating system error'
    const advice = isPermission
      ? `Tell the user that the path could not be read. ${DO_NOT_FALLBACK_SHELL}.`
      : `Run the search once more. If it fails again, tell the user that the search is failing. ${DO_NOT_FALLBACK_SHELL}: it can also reach other files, which this tool is set to leave out.`
    super(
      `Search failed: ripgrep could not read the path it was given (${reason}, os error ${osError}), so nothing was searched. This is not a "no matches" result. ${advice}`,
      'ripgrep could not read its target',
    )
    this.name = 'RipgrepTargetUnreadableError'
  }
}

/**
 * SEA `AW` — ripgrep exited abnormally with no results under rejectOnInputError.
 */
export class RipgrepAbnormalExitError extends TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  constructor() {
    super(
      'The search failed, so this is not a "no matches" result: matches may exist. What happened to the search program (ripgrep) is not known, and no results were read. Run the search once more. If it fails again, tell the user that searches are failing. Do not run a recursive search in the shell instead (for example grep -r, find or rg): it can reach what this tool is set to leave out.',
      'ripgrep unexpected exit with no results',
    )
    this.name = 'RipgrepAbnormalExitError'
  }
}

/**
 * SEA `kW` — ripgrep exceeded maxBuffer before a single complete line was read.
 */
export class RipgrepOutputTooLargeError extends TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  constructor(stream: 'stdout' | 'stderr') {
    const capMb = DEFAULT_MAX_BUFFER_BYTES / 1e6
    super(
      stream === 'stdout'
        ? `Ripgrep output passed the ${capMb}MB limit before a single complete line was read, so there are no usable results: at least one matching line is extremely long. Try a more specific pattern or path, or exclude very large files.`
        : `Ripgrep produced more than ${capMb}MB of error output (for example per-file permission warnings) before any result line, so the search is incomplete. Try a more specific path.`,
      'ripgrep output over cap before first complete line',
    )
    this.name = 'RipgrepOutputTooLargeError'
  }
}

const SPAWN_RESOURCE_CODES = new Set(['EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE'])
const SPAWN_RESOURCE_MESSAGES = new Map<
  string,
  { reason: string; advice: string }
>([
  [
    'EAGAIN',
    {
      reason: 'a limit on processes or threads was reached',
      advice:
        'this machine has reached a limit on processes; closing other programs can help',
    },
  ],
  [
    'ENOMEM',
    {
      reason: 'there is not enough memory',
      advice:
        'this machine is short of memory; closing other programs can help',
    },
  ],
  [
    'EMFILE',
    {
      reason: 'this Claude Code process has too many files open',
      advice: 'Claude Code needs a restart',
    },
  ],
  [
    'ENFILE',
    {
      reason: 'the system has too many files open',
      advice:
        'this machine has too many files open; closing other programs can help',
    },
  ],
])
const DEFAULT_SPAWN_RESOURCE_MSG = {
  reason: 'the system ran out of a resource',
  advice: 'this machine is short of a resource needed to start programs',
}

/**
 * SEA `Uh` — ripgrep could not start due to OS resource exhaustion.
 */
export class RipgrepSpawnResourceError extends TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  constructor(code: string) {
    const { reason, advice } =
      SPAWN_RESOURCE_MESSAGES.get(code) ?? DEFAULT_SPAWN_RESOURCE_MSG
    super(
      `ripgrep could not start, so nothing was searched and matches may still exist: the operating system could not start it because ${reason} (${code}). Retry in a moment. If it keeps failing, tell the user that ${advice}.`,
      'ripgrep not started: the OS could not create another process',
    )
    this.name = 'RipgrepSpawnResourceError'
  }

  static from(
    err: unknown,
    rejectOnInputError?: boolean,
  ): RipgrepSpawnResourceError | undefined {
    if (!rejectOnInputError) return undefined
    const code = getErrnoCode(err)
    const isSpawn =
      err instanceof Error &&
      'syscall' in err &&
      typeof err.syscall === 'string' &&
      err.syscall.startsWith('spawn')
    if (code !== undefined && SPAWN_RESOURCE_CODES.has(code) && isSpawn) {
      return new RipgrepSpawnResourceError(code)
    }
    return undefined
  }
}

function ripGrepRaw(
  args: string[],
  target: string,
  abortSignal: AbortSignal,
  callback: (
    error: ExecFileException | null,
    stdout: string,
    stderr: string,
  ) => void,
  singleThread = false,
  cwd?: string,
  timeoutMs?: number,
): ChildProcess {
  // NB: When running interactively, ripgrep does not require a path as its last
  // argument, but when run non-interactively, it will hang unless a path or file
  // pattern is provided

  const { rgPath, rgArgs, argv0 } = ripgrepCommand()

  // Use single-threaded mode only if explicitly requested for this call's retry
  const threadArgs = singleThread ? ['-j', '1'] : []
  const fullArgs = [...rgArgs, ...threadArgs, ...args, target]
  // Allow timeout to be configured via env var (in seconds), otherwise use platform defaults
  // WSL has severe performance penalty for file reads (3-5x slower on WSL2)
  const timeout =
    timeoutMs !== undefined && timeoutMs > 0 ? timeoutMs : getRipgrepTimeoutMs()

  // Prefer spawn when we need argv0 (embedded rg) or windowsHide.
  //
  // Official densable (2.1.88 e44 / 2.1.153 WM_): native is always
  // embedded+argv0 → spawn(..., { argv0, windowsHide:true }); only the
  // non-argv0 branch uses execFile (no windowsHide). Official never
  // special-cases win32 to a separate rg.exe.
  //
  // LOCAL (not official densable): 69de73ae forces Windows bundled mode
  // onto packaged rg.exe so Git Bash cannot spawn full claude.exe via
  // argv0. That path has no argv0, so without this win32 spawn gate
  // execFile flashes a conhost per Grep/Glob. windowsHide intent matches
  // official; the platform branch is local.
  //
  // Timeout: SIGTERM alone may not kill ripgrep if it's blocked in
  // uninterruptible I/O. Escalate to SIGKILL after 5s. On Windows,
  // child.kill('SIGTERM') / SIGKILL throw — use default signal.
  if (argv0 || process.platform === 'win32') {
    const child = spawn(rgPath, fullArgs, {
      ...(argv0 ? { argv0 } : {}),
      ...(cwd ? { cwd } : {}),
      env: internalToolSubprocessEnv(),
      signal: abortSignal,
      // Prevent visible console window on Windows (no-op on other platforms)
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    let stdoutTruncated = false
    let stderrTruncated = false

    child.stdout?.on('data', (data: Buffer) => {
      if (!stdoutTruncated) {
        stdout += data.toString()
        if (stdout.length > MAX_BUFFER_SIZE) {
          stdout = stdout.slice(0, MAX_BUFFER_SIZE)
          stdoutTruncated = true
        }
      }
    })

    child.stderr?.on('data', (data: Buffer) => {
      if (!stderrTruncated) {
        stderr += data.toString()
        if (stderr.length > MAX_BUFFER_SIZE) {
          stderr = stderr.slice(0, MAX_BUFFER_SIZE)
          stderrTruncated = true
        }
      }
    })

    let killTimeoutId: ReturnType<typeof setTimeout> | undefined
    let forceEndTimer: ReturnType<typeof setTimeout> | undefined
    const timeoutId = setTimeout(() => {
      if (process.platform === 'win32') {
        child.kill()
      } else {
        child.kill('SIGTERM')
        killTimeoutId = setTimeout(c => c.kill('SIGKILL'), 5_000, child)
        killTimeoutId.unref?.()
      }
      // #1500: fallback timer if process doesn't exit after kill — destroy streams and settle
      forceEndTimer = setTimeout(() => {
        if (settled) return
        settled = true
        clearTimeout(killTimeoutId)
        child.stdout?.destroy()
        child.stderr?.destroy()
        const error: ExecFileException = new Error(
          `ripgrep timed out after ${timeout}ms`,
        )
        error.signal = 'SIGKILL'
        callback(error, stdout, stderr)
      }, 6_000)
      forceEndTimer.unref?.()
    }, timeout)

    // On Windows, both 'close' and 'error' can fire for the same process
    // (e.g. when AbortSignal kills the child). Guard against double-callback.
    let settled = false
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutId)
      clearTimeout(killTimeoutId)
      clearTimeout(forceEndTimer)
      if (code === 0 || code === 1) {
        // 0 = matches found, 1 = no matches (both are success)
        callback(null, stdout, stderr)
      } else {
        const error: ExecFileException = new Error(
          `ripgrep exited with code ${code}`,
        )
        error.code = code ?? undefined
        error.signal = signal ?? undefined
        callback(error, stdout, stderr)
      }
    })

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutId)
      clearTimeout(killTimeoutId)
      clearTimeout(forceEndTimer)
      const error: ExecFileException = err
      callback(error, stdout, stderr)
    })

    return child
  }

  // Non-Windows, non-embedded: execFile is fine (no conhost flash).
  return execFile(
    rgPath,
    fullArgs,
    {
      maxBuffer: MAX_BUFFER_SIZE,
      env: internalToolSubprocessEnv(),
      signal: abortSignal,
      timeout,
      killSignal: 'SIGKILL',
      ...(cwd ? { cwd } : {}),
    },
    callback,
  )
}

/**
 * Stream-count lines from `rg --files` without buffering stdout.
 *
 * On large repos (e.g. 247k files, 16MB of paths), calling `ripGrep()` just
 * to read `.length` materializes the full stdout string plus a 247k-element
 * array. This counts newline bytes per chunk instead; peak memory is one
 * stream chunk (~64KB).
 *
 * Intentionally minimal: the only caller is telemetry (countFilesRoundedRg),
 * which swallows all errors. No EAGAIN retry, no stderr capture, no internal
 * timeout (callers pass AbortSignal.timeout; spawn's signal option kills rg).
 */
async function ripGrepFileCount(
  args: string[],
  target: string,
  abortSignal: AbortSignal,
): Promise<number> {
  await codesignRipgrepIfNecessary()
  const { rgPath, rgArgs, argv0 } = ripgrepCommand()

  return new Promise<number>((resolve, reject) => {
    const child = spawn(rgPath, [...rgArgs, ...args, target], {
      argv0,
      env: internalToolSubprocessEnv(),
      signal: abortSignal,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })

    let lines = 0
    child.stdout?.on('data', (chunk: Buffer) => {
      lines += countCharInString(chunk, '\n')
    })

    // On Windows, both 'close' and 'error' can fire for the same process.
    let settled = false
    child.on('close', code => {
      if (settled) return
      settled = true
      if (code === 0 || code === 1) resolve(lines)
      else reject(new Error(`rg --files exited ${code}`))
    })
    child.on('error', err => {
      if (settled) return
      settled = true
      reject(err)
    })
  })
}

/**
 * Stream lines from ripgrep as they arrive, calling `onLines` per stdout chunk.
 *
 * Unlike `ripGrep()` which buffers the entire stdout, this flushes complete
 * lines as soon as each chunk arrives — first results paint while rg is still
 * walking the tree (the fzf `change:reload` pattern). Partial trailing lines
 * are carried across chunk boundaries.
 *
 * Callers that want to stop early (e.g. after N matches) should abort the
 * signal — spawn's signal option kills rg. No EAGAIN retry, no internal
 * timeout, stderr is ignored; interactive callers own recovery.
 */
export async function ripGrepStream(
  args: string[],
  target: string,
  abortSignal: AbortSignal,
  onLines: (lines: string[]) => void,
): Promise<void> {
  await codesignRipgrepIfNecessary()
  const { rgPath, rgArgs, argv0 } = ripgrepCommand()

  return new Promise<void>((resolve, reject) => {
    const child = spawn(rgPath, [...rgArgs, ...args, target], {
      argv0,
      env: internalToolSubprocessEnv(),
      signal: abortSignal,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })

    const stripCR = (l: string) => (l.endsWith('\r') ? l.slice(0, -1) : l)
    let remainder = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      const data = remainder + chunk.toString()
      const lines = data.split('\n')
      remainder = lines.pop() ?? ''
      if (lines.length) onLines(lines.map(stripCR))
    })

    // On Windows, both 'close' and 'error' can fire for the same process.
    let settled = false
    child.on('close', code => {
      if (settled) return
      // Abort races close — don't flush a torn tail from a killed process.
      // Promise still settles: spawn's signal option fires 'error' with
      // AbortError → reject below.
      if (abortSignal.aborted) return
      settled = true
      if (code === 0 || code === 1) {
        if (remainder) onLines([stripCR(remainder)])
        resolve()
      } else {
        reject(new Error(`ripgrep exited with code ${code}`))
      }
    })
    child.on('error', err => {
      if (settled) return
      settled = true
      reject(err)
    })
  })
}

export async function ripGrep(
  args: string[],
  target: string,
  abortSignal: AbortSignal,
  options?: RipGrepOptions,
): Promise<string[]> {
  await codesignRipgrepIfNecessary()

  // Test ripgrep on first use and cache the result (fire and forget)
  void testRipgrepOnFirstUse().catch(error => {
    logError(error)
  })

  // Official 2.1.352 (#339): On Windows, reuse one search process for Grep and
  // Glob across all providers (including Bedrock, Vertex, and Foundry) unless
  // opted out via USE_BUILTIN_RIPGREP=0 with system `rg` on PATH.
  if (
    shouldReuseWindowsRipgrepProcess({
      mode: getRipgrepConfig().mode,
    })
  ) {
    const reused = await tryRunThroughWindowsRipgrepPool(
      args,
      target,
      abortSignal,
      options,
    )
    if (reused !== null) {
      return reused
    }
  }

  return new Promise((resolve, reject) => {
    const handleResult = (
      error: ExecFileException | null,
      stdout: string,
      stderr: string,
      isRetry: boolean,
    ): void => {
      // Success case
      if (!error) {
        if (options?.rejectOnPartial && stdout.length >= MAX_BUFFER_SIZE) {
          reject(
            new RipgrepTimeoutError(
              'Ripgrep output exceeded the output buffer and was truncated.',
              [],
            ),
          )
          return
        }
        resolve(
          stdout
            .trim()
            .split('\n')
            .map(line => line.replace(/\r$/, ''))
            .filter(Boolean),
        )
        return
      }

      // Exit code 1 is normal "no matches"
      if (error.code === 1) {
        resolve([])
        return
      }

      // Critical errors that indicate ripgrep is broken, not "no matches"
      // These should be surfaced to the user rather than silently returning empty results
      const CRITICAL_ERROR_CODES = ['ENOENT', 'EACCES', 'EPERM']
      if (CRITICAL_ERROR_CODES.includes(error.code as string)) {
        reject(error)
        return
      }

      // If we hit thread-spawn EAGAIN and haven't retried yet, retry with single-threaded mode
      // Note: We only use -j 1 for this specific retry, not for future calls.
      // Persisting single-threaded mode globally caused timeouts on large repos
      // where EAGAIN was just a transient startup error.
      // Official 2.1.352 (#319): never discard matches or repeat a finished
      // macOS search that hit an online-only (iCloud dataless) file (os error 35).
      if (!isRetry && isThreadSpawnEagainError(stderr, stdout)) {
        logForDebugging(
          `rg EAGAIN error detected, retrying with single-threaded mode (-j 1)`,
        )
        logEvent('tengu_ripgrep_eagain_retry', {})
        try {
          ripGrepRaw(
            args,
            target,
            abortSignal,
            (retryError, retryStdout, retryStderr) => {
              handleResult(retryError, retryStdout, retryStderr, true)
            },
            true, // Force single-threaded mode for this retry only
            options?.cwd,
            options?.timeoutMs,
          )
        } catch (retrySpawnError) {
          reject(
            retrySpawnError instanceof Error
              ? retrySpawnError
              : new Error(String(retrySpawnError)),
          )
        }
        return
      }

      // For all other errors, try to return partial results if available
      const hasOutput = stdout && stdout.trim().length > 0
      const isTimeout =
        error.signal === 'SIGTERM' ||
        error.signal === 'SIGKILL' ||
        error.code === 'ABORT_ERR' ||
        error.name === 'AbortError'
      const isBufferOverflow =
        error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      // densable: unexplained code=undefined exits (common signal-ish set)
      const isUnexplainedSignal =
        error.code === undefined &&
        (error.signal === undefined ||
          error.signal === 'SIGHUP' ||
          error.signal === 'SIGINT' ||
          error.signal === 'SIGPIPE')

      let lines: string[] = []
      if (hasOutput) {
        lines = stdout
          .trim()
          .split('\n')
          .map(line => line.replace(/\r$/, ''))
          .filter(Boolean)
        // Drop last line for timeouts and buffer overflow - it may be incomplete
        if (
          lines.length > 0 &&
          (isTimeout || isBufferOverflow || isUnexplainedSignal)
        ) {
          lines = lines.slice(0, -1)
        }
      }

      logForDebugging(
        `rg error (signal=${error.signal}, code=${error.code}, stderr: ${stderr}), ${lines.length} results`,
      )

      // Official 2.1.354 (#85): when stopped by a "Send now" interrupt message,
      // resolve with any complete partial lines collected so far so GrepTool
      // and GlobTool return partial results with `stoppedByMessage: true`
      // instead of throwing raw ABORT_ERR.
      if (abortSignal.aborted && isInterruptAbortReason(abortSignal.reason)) {
        resolve(lines)
        return
      }

      // #1570: rejectOnPartial rejects with RipgrepTimeoutError on timeout/kill/overflow
      if (
        options?.rejectOnPartial &&
        (isTimeout || isBufferOverflow || isUnexplainedSignal)
      ) {
        if (
          abortSignal.aborted &&
          (abortSignal.reason as { name?: string } | undefined)?.name !==
            'TimeoutError'
        ) {
          reject(error)
        } else {
          reject(
            new RipgrepTimeoutError(
              'Ripgrep listing is incomplete: it timed out, was killed or exceeded the output buffer.',
              lines,
            ),
          )
        }
        return
      }

      // densable f1e: rejectOnInputError + exit 2 + empty stdout + iaT stderr → YTm
      if (
        options?.rejectOnInputError &&
        error.code === 2 &&
        lines.length === 0 &&
        RIPGREP_INPUT_ERROR_RE.test(stderr)
      ) {
        reject(new RipgrepUsageError(stderr))
        return
      }

      // SEA RW: rejectOnInputError + exit 2 + rg: <target>: ... (os error N)
      if (
        options?.rejectOnInputError &&
        error.code === 2 &&
        lines.every(l => l.endsWith('"type":"summary"}')) &&
        stderr.startsWith(`rg: ${target}: `) &&
        !stderr.trimEnd().includes('\n')
      ) {
        const osErrMatch = /\(os error (\d+)\)\s*$/.exec(stderr)
        const osErr = osErrMatch ? Number(osErrMatch[1]) : NaN
        const ignoredNotFound =
          target !== PROC_SELF_FD_3 &&
          (getPlatform() === 'windows'
            ? [WIN_ERROR_FILE_NOT_FOUND, WIN_ERROR_PATH_NOT_FOUND]
            : [POSIX_ENOENT, POSIX_ENOTDIR]
          ).includes(osErr)
        if (!Number.isNaN(osErr) && !ignoredNotFound) {
          reject(new RipgrepTargetUnreadableError(osErr))
          return
        }
      }

      // code 2 = ripgrep usage error (already handled); ABORT_ERR = caller
      // explicitly aborted (not an error, just a cancellation — interactive
      // callers may abort on every keystroke-after-debounce).
      if (error.code !== 2 && error.code !== 'ABORT_ERR') {
        logError(error)
        const spawnErr = RipgrepSpawnResourceError.from(
          error,
          options?.rejectOnInputError,
        )
        if (spawnErr && lines.length === 0) {
          reject(spawnErr)
          return
        }
        if (
          lines.length === 0 &&
          options?.rejectOnInputError &&
          (error.code as unknown) !== 'ECHILD' &&
          !isTimeout &&
          !isBufferOverflow &&
          !isUnexplainedSignal &&
          !abortSignal.aborted
        ) {
          reject(new RipgrepAbnormalExitError())
          return
        }
      }

      if (
        isBufferOverflow &&
        lines.length === 0 &&
        options?.rejectOnInputError
      ) {
        reject(
          new RipgrepOutputTooLargeError(
            error.message.startsWith('stderr') ? 'stderr' : 'stdout',
          ),
        )
        return
      }

      // If we timed out with no results, throw an error so Claude knows the search
      // didn't complete rather than thinking there were no matches
      if (isTimeout && lines.length === 0) {
        reject(
          new RipgrepTimeoutError(
            `Ripgrep search timed out after ${getPlatform() === 'wsl' ? 60 : 20} seconds. The search may have matched files but did not complete in time. Try searching a more specific path or pattern.`,
            lines,
          ),
        )
        return
      }

      resolve(lines)
    }

    ripGrepRaw(
      args,
      target,
      abortSignal,
      (error, stdout, stderr) => {
        handleResult(error, stdout, stderr, false)
      },
      false,
      options?.cwd,
    )
  })
}

/**
 * Count files in a directory recursively using ripgrep and round to the nearest power of 10 for privacy
 *
 * This is much more efficient than using native Node.js methods for counting files
 * in large directories since it uses ripgrep's highly optimized file traversal.
 *
 * @param path Directory path to count files in
 * @param abortSignal AbortSignal to cancel the operation
 * @param ignorePatterns Optional additional patterns to ignore (beyond .gitignore)
 * @returns Approximate file count rounded to the nearest power of 10
 */
export const countFilesRoundedRg = memoizePerHost(
  async (
    dirPath: string,
    abortSignal: AbortSignal,
    ignorePatterns: string[] = [],
  ): Promise<number | undefined> => {
    // Skip file counting if we're in the home directory to avoid triggering
    // macOS TCC permission dialogs for Desktop, Downloads, Documents, etc.
    if (path.resolve(dirPath) === path.resolve(homedir())) {
      return undefined
    }

    try {
      // Build ripgrep arguments:
      // --files: List files that would be searched (rather than searching them)
      // --count: Only print a count of matching lines for each file
      // --no-ignore-parent: Don't respect ignore files in parent directories
      // --hidden: Search hidden files and directories
      const args = ['--files', '--hidden']

      // Add ignore patterns if provided
      ignorePatterns.forEach(pattern => {
        args.push('--glob', `!${pattern}`)
      })

      const count = await ripGrepFileCount(args, dirPath, abortSignal)

      // Round to nearest power of 10 for privacy
      if (count === 0) return 0

      const magnitude = Math.floor(Math.log10(count))
      const power = 10 ** magnitude

      // Round to nearest power of 10
      // e.g., 8 -> 10, 42 -> 100, 350 -> 100, 750 -> 1000
      return Math.round(count / power) * power
    } catch (error) {
      // AbortSignal.timeout firing is expected on large/slow repos, not an error.
      if ((error as Error)?.name !== 'AbortError') logError(error)
    }
  },
  // lodash memoize's default resolver only uses the first argument.
  // ignorePatterns affect the result, so include them in the cache key.
  // abortSignal is intentionally excluded — it doesn't affect the count.
  (dirPath, _abortSignal, ignorePatterns = []) =>
    `${dirPath}|${ignorePatterns.join(',')}`,
)

type RipgrepRuntimeHostState = {
  ripgrepStatus: {
    working: boolean
    lastTested: number
    config: RipgrepConfig
    note?: string
  } | null
  alreadyDoneSignCheck: boolean
}

const ripgrepRuntimeHostSlot = new HostSlot<RipgrepRuntimeHostState>(() => ({
  ripgrepStatus: null,
  alreadyDoneSignCheck: false,
}))

function getRipgrepRuntimeHostState(): RipgrepRuntimeHostState {
  return ripgrepRuntimeHostSlot.of(getBootstrapSessionHost())
}

/**
 * Get ripgrep status and configuration info
 * Returns current configuration immediately, with working status if available
 */
export function getRipgrepStatus(): {
  mode: 'system' | 'builtin' | 'embedded'
  path: string
  working: boolean | null // null if not yet tested
  note?: string
} {
  const config = getRipgrepConfig()
  const { ripgrepStatus } = getRipgrepRuntimeHostState()
  return {
    mode: config.mode,
    path: config.command,
    working: ripgrepStatus?.working ?? null,
    note: ripgrepStatus?.note ?? config.note,
  }
}

/**
 * Test ripgrep availability on first use and cache the result
 */
const testRipgrepOnFirstUse = memoizePerHost(async (): Promise<void> => {
  const hostState = getRipgrepRuntimeHostState()
  // Already tested
  if (hostState.ripgrepStatus !== null) {
    return
  }

  const config = getRipgrepConfig()

  try {
    let test: { code: number; stdout: string }

    // For embedded ripgrep, use node:child_process spawn with argv0
    if (config.argv0) {
      test = await new Promise<{ code: number; stdout: string }>(
        (resolve, reject) => {
          const proc = spawn(config.command, ['--version'], {
            argv0: config.argv0,
            stdio: ['ignore', 'pipe', 'ignore'],
          })
          const stdoutChunks: Buffer[] = []
          let settled = false
          const timer = setTimeout(() => {
            if (settled) return
            settled = true
            try {
              proc.kill('SIGKILL')
            } catch {
              // already exited
            }
            proc.stdout?.destroy()
            reject(
              new Error(
                'Embedded ripgrep --version probe timed out after 5000ms',
              ),
            )
          }, 5000)
          timer.unref?.()
          proc.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
          proc.once('error', err => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            reject(err)
          })
          proc.once('close', code => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve({
              code: code ?? 1,
              stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            })
          })
        },
      )
    } else {
      test = await execFileNoThrow(
        config.command,
        [...config.args, '--version'],
        {
          timeout: 5000,
        },
      )
    }

    const working =
      test.code === 0 && !!test.stdout && test.stdout.startsWith('ripgrep ')

    hostState.ripgrepStatus = {
      working,
      lastTested: Date.now(),
      config,
      note: config.note,
    }

    logForDebugging(
      `Ripgrep first use test: ${working ? 'PASSED' : 'FAILED'} (mode=${config.mode}, path=${config.command})`,
    )

    // Log telemetry for actual ripgrep availability
    logEvent('tengu_ripgrep_availability', {
      working: working ? 1 : 0,
      using_system: config.mode === 'system' ? 1 : 0,
    })
  } catch (error) {
    hostState.ripgrepStatus = {
      working: false,
      lastTested: Date.now(),
      config,
      note: config.note,
    }
    logError(error)
  }
})

async function codesignRipgrepIfNecessary() {
  const hostState = getRipgrepRuntimeHostState()
  if (process.platform !== 'darwin' || hostState.alreadyDoneSignCheck) {
    return
  }

  hostState.alreadyDoneSignCheck = true

  // Only sign the standalone vendored rg binary (npm builds)
  const config = getRipgrepConfig()
  if (config.mode !== 'builtin') {
    return
  }
  const builtinPath = config.command

  // First, check to see if ripgrep is already signed
  const lines = (
    await execFileNoThrow('codesign', ['-vv', '-d', builtinPath], {
      preserveOutputOnError: false,
    })
  ).stdout.split('\n')

  const needsSigned = lines.find(line => line.includes('linker-signed'))
  if (!needsSigned) {
    return
  }

  try {
    const signResult = await execFileNoThrow('codesign', [
      '--sign',
      '-',
      '--force',
      '--preserve-metadata=entitlements,requirements,flags,runtime',
      builtinPath,
    ])

    if (signResult.code !== 0) {
      logError(
        new Error(
          `Failed to sign ripgrep: ${signResult.stdout} ${signResult.stderr}`,
        ),
      )
    }

    const quarantineResult = await execFileNoThrow('xattr', [
      '-d',
      'com.apple.quarantine',
      builtinPath,
    ])

    if (quarantineResult.code !== 0) {
      logError(
        new Error(
          `Failed to remove quarantine: ${quarantineResult.stdout} ${quarantineResult.stderr}`,
        ),
      )
    }
  } catch (e) {
    logError(e)
  }
}

// ============================================================================
// Official 2.1.352 (#339): Windows reusable search process for Grep & Glob
// (enabled across all providers including Bedrock, Vertex, and Foundry;
// opt out by setting USE_BUILTIN_RIPGREP=0 with system `rg` on PATH).
// ============================================================================

export const WINDOWS_RIPGREP_IDLE_TIMEOUT_MS = 60_000
const MAX_WINDOWS_RIPGREP_CONCURRENCY = 4

export type WindowsRipgrepSearchRequest = {
  args: string[]
  target: string
  cwd?: string
  rgPath: string
  rgArgs: string[]
}

export type WindowsRipgrepSearchResponse = {
  code: number
  stdout: string
  stderr: string
}

export type WindowsRipgrepWorkerTransport = {
  pid?: number
  isAlive: () => boolean
  run: (
    request: WindowsRipgrepSearchRequest,
    abortSignal: AbortSignal,
  ) => Promise<WindowsRipgrepSearchResponse>
  dispose: () => void
}

export type WindowsRipgrepWorkerFactory = (
  rgPath: string,
  rgArgs: string[],
) => WindowsRipgrepWorkerTransport | null

export type WindowsRipgrepPoolStats = {
  spawnCount: number
  reuseCount: number
  fallbackCount: number
  active: boolean
  lastUsedAt: number | null
}

type WindowsRipgrepSemaphoreWaiter = {
  resolve: () => void
  reject: (err: Error) => void
  abortSignal: AbortSignal
  onAbort: () => void
}

type WindowsRipgrepPoolHostState = {
  worker: WindowsRipgrepWorkerTransport | null
  workerRgPath: string | null
  idleTimer: ReturnType<typeof setTimeout> | null
  unregisterCleanup: (() => void) | null
  inFlight: number
  waiters: WindowsRipgrepSemaphoreWaiter[]
  defaultBrokerDisabled: boolean
  spawnCount: number
  reuseCount: number
  fallbackCount: number
  lastUsedAt: number | null
  customFactory: WindowsRipgrepWorkerFactory | null
  platformOverrideForTesting: NodeJS.Platform | 'windows' | null
}

const windowsRipgrepPoolSlot = new HostSlot<WindowsRipgrepPoolHostState>(
  () => ({
    worker: null,
    workerRgPath: null,
    idleTimer: null,
    unregisterCleanup: null,
    inFlight: 0,
    waiters: [],
    defaultBrokerDisabled: false,
    spawnCount: 0,
    reuseCount: 0,
    fallbackCount: 0,
    lastUsedAt: null,
    customFactory: null,
    platformOverrideForTesting: null,
  }),
)

function getWindowsRipgrepPoolState(): WindowsRipgrepPoolHostState {
  return windowsRipgrepPoolSlot.of(getBootstrapSessionHost())
}

/**
 * Official 2.1.352 (#339): Decide whether Grep/Glob should reuse a single
 * search process on Windows. Enabled across all API providers (including
 * Bedrock, Vertex, and Foundry) and when telemetry is disabled; opted out when
 * `USE_BUILTIN_RIPGREP=0` and `rg` is available on `PATH`.
 */
export function shouldReuseWindowsRipgrepProcess(opts?: {
  platform?: NodeJS.Platform | 'windows'
  env?: NodeJS.ProcessEnv
  mode?: RipgrepConfig['mode']
  hasSystemRg?: boolean
  provider?: string
}): boolean {
  const hostState = getWindowsRipgrepPoolState()
  const platform =
    opts?.platform ?? hostState.platformOverrideForTesting ?? process.platform
  if (platform !== 'win32' && platform !== 'windows') {
    return false
  }
  const env = opts?.env ?? process.env
  if (isEnvDefinedFalsy(env.USE_BUILTIN_RIPGREP)) {
    const systemRgPresent =
      opts?.hasSystemRg ??
      (opts?.mode === 'system' || findExecutable('rg', []).cmd !== 'rg')
    if (systemRgPresent) {
      return false
    }
  }
  // Explicitly provider-agnostic (firstParty, bedrock, vertex, foundry, etc.)
  void opts?.provider
  return true
}

/**
 * Default persistent Windows search broker worker: spawns a single long-lived
 * helper process (node/bun runtime script) that receives JSON search requests
 * over stdin and returns framed JSON responses over stdout, reusing one host
 * broker process across Grep & Glob calls without per-call process setup.
 * Returns `null` when unavailable so callers fall back to `ripGrepRaw`.
 */
function createDefaultWindowsRipgrepWorker(
  rgPath: string,
  rgArgs: string[],
): WindowsRipgrepWorkerTransport | null {
  if (process.platform !== 'win32') {
    return null
  }
  const brokerScript = [
    "const { spawn } = require('child_process');",
    "const readline = require('readline');",
    'const active = new Map();',
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'rl.on("line", line => {',
    '  if (!line.trim()) return;',
    '  let req; try { req = JSON.parse(line); } catch { return; }',
    '  if (req.type === "cancel") {',
    '    const proc = active.get(req.id);',
    '    if (proc) { active.delete(req.id); try { proc.kill(); } catch {} }',
    '    return;',
    '  }',
    '  const child = spawn(req.rgPath, [...(req.rgArgs || []), ...(req.args || []), req.target], { cwd: req.cwd || undefined, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });',
    '  active.set(req.id, child);',
    '  let stdout = "", stderr = "", settled = false;',
    '  const finish = (code, errStr) => {',
    '    if (settled) return; settled = true; active.delete(req.id);',
    '    process.stdout.write(JSON.stringify({ id: req.id, code, stdout, stderr: errStr ?? stderr }) + "\\n");',
    '  };',
    '  child.stdout.on("data", d => { if (stdout.length < 20000000) stdout += d.toString(); });',
    '  child.stderr.on("data", d => { if (stderr.length < 20000000) stderr += d.toString(); });',
    '  child.on("error", err => finish(-1, String(err)));',
    '  child.on("close", code => finish(code ?? 1));',
    '});',
  ].join(' ')

  let child: ChildProcess
  try {
    child = spawn(process.execPath, ['-e', brokerScript], {
      env: { ...internalToolSubprocessEnv(), BUN_BE_BUN: '1' },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    })
  } catch {
    return null
  }

  let alive = true
  let nextId = 1
  const pending = new Map<
    number,
    {
      resolve: (res: WindowsRipgrepSearchResponse) => void
      reject: (err: Error) => void
    }
  >()
  let buffer = ''

  const failAll = (err: Error) => {
    alive = false
    for (const entry of pending.values()) {
      entry.reject(err)
    }
    pending.clear()
  }

  child.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    let idx = buffer.indexOf('\n')
    while (idx !== -1) {
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      if (line.trim()) {
        try {
          const parsed = JSON.parse(line) as {
            id: number
            code: number
            stdout: string
            stderr: string
          }
          const waiter = pending.get(parsed.id)
          if (waiter) {
            pending.delete(parsed.id)
            waiter.resolve({
              code: parsed.code,
              stdout: parsed.stdout,
              stderr: parsed.stderr,
            })
          }
        } catch {
          // Ignore malformed framing line
        }
      }
      idx = buffer.indexOf('\n')
    }
  })

  child.once('error', err => failAll(err))
  child.once('exit', () => failAll(new Error('Windows ripgrep worker exited')))

  // Keep reference to rgPath/rgArgs for diagnostics
  void rgPath
  void rgArgs

  return {
    pid: child.pid,
    isAlive: () =>
      alive &&
      child.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null,
    run: (request, abortSignal) =>
      new Promise<WindowsRipgrepSearchResponse>((resolve, reject) => {
        if (abortSignal.aborted) {
          const abortErr = new Error('The operation was aborted')
          abortErr.name = 'AbortError'
          reject(abortErr)
          return
        }
        if (!alive || !child.stdin || child.stdin.destroyed) {
          reject(new Error('Windows ripgrep worker is not alive'))
          return
        }
        const id = nextId++
        const onAbort = () => {
          if (pending.delete(id)) {
            if (alive && child.stdin && !child.stdin.destroyed) {
              try {
                child.stdin.write(JSON.stringify({ type: 'cancel', id }) + '\n')
              } catch {
                // ignore broken pipe on cancel
              }
            }
            const abortErr = new Error('The operation was aborted')
            abortErr.name = 'AbortError'
            reject(abortErr)
          }
        }
        abortSignal.addEventListener('abort', onAbort, { once: true })
        pending.set(id, {
          resolve: res => {
            abortSignal.removeEventListener('abort', onAbort)
            resolve(res)
          },
          reject: err => {
            abortSignal.removeEventListener('abort', onAbort)
            reject(err)
          },
        })
        try {
          child.stdin.write(
            JSON.stringify({ type: 'run', id, ...request }) + '\n',
          )
        } catch (writeErr) {
          if (pending.delete(id)) {
            abortSignal.removeEventListener('abort', onAbort)
            reject(
              writeErr instanceof Error
                ? writeErr
                : new Error(String(writeErr)),
            )
          }
        }
      }),
    dispose: () => {
      alive = false
      try {
        child.stdin?.end()
      } catch {
        // ignore
      }
      try {
        child.kill()
      } catch {
        // ignore
      }
      failAll(new Error('Windows ripgrep worker disposed'))
    },
  }
}

export function disposeWindowsRipgrepPool(): void {
  const state = getWindowsRipgrepPoolState()
  if (state.idleTimer !== null) {
    clearTimeout(state.idleTimer)
    state.idleTimer = null
  }
  if (state.worker !== null) {
    state.worker.dispose()
    state.worker = null
    state.workerRgPath = null
  }
  const pendingWaiters = state.waiters.splice(0)
  for (const waiter of pendingWaiters) {
    waiter.abortSignal.removeEventListener('abort', waiter.onAbort)
    const abortErr = new Error('Windows ripgrep worker disposed')
    abortErr.name = 'AbortError'
    waiter.reject(abortErr)
  }
  state.inFlight = 0
  state.unregisterCleanup?.()
  state.unregisterCleanup = null
}

function scheduleWindowsRipgrepIdleDispose(
  state: WindowsRipgrepPoolHostState,
): void {
  if (state.idleTimer !== null) {
    clearTimeout(state.idleTimer)
  }
  state.idleTimer = setTimeout(() => {
    disposeWindowsRipgrepPool()
  }, WINDOWS_RIPGREP_IDLE_TIMEOUT_MS)
  state.idleTimer.unref?.()
}

function acquireWindowsRipgrepSlot(
  state: WindowsRipgrepPoolHostState,
  abortSignal: AbortSignal,
): Promise<() => void> {
  const release = (() => {
    let done = false
    return () => {
      if (done) return
      done = true
      state.inFlight = Math.max(0, state.inFlight - 1)
      while (
        state.waiters.length > 0 &&
        state.inFlight < MAX_WINDOWS_RIPGREP_CONCURRENCY
      ) {
        const next = state.waiters.shift()!
        next.abortSignal.removeEventListener('abort', next.onAbort)
        if (next.abortSignal.aborted) {
          const abortErr = new Error('The operation was aborted')
          abortErr.name = 'AbortError'
          next.reject(abortErr)
          continue
        }
        state.inFlight++
        next.resolve()
        break
      }
    }
  })()

  if (abortSignal.aborted) {
    const abortErr = new Error('The operation was aborted')
    abortErr.name = 'AbortError'
    return Promise.reject(abortErr)
  }
  if (state.inFlight < MAX_WINDOWS_RIPGREP_CONCURRENCY) {
    state.inFlight++
    return Promise.resolve(release)
  }
  return new Promise<() => void>((resolve, reject) => {
    const waiter: WindowsRipgrepSemaphoreWaiter = {
      resolve: () => resolve(release),
      reject,
      abortSignal,
      onAbort: () => {
        const idx = state.waiters.indexOf(waiter)
        if (idx >= 0) {
          state.waiters.splice(idx, 1)
          const abortErr = new Error('The operation was aborted')
          abortErr.name = 'AbortError'
          reject(abortErr)
        }
      },
    }
    abortSignal.addEventListener('abort', waiter.onAbort, { once: true })
    state.waiters.push(waiter)
  })
}

async function tryRunThroughWindowsRipgrepPool(
  args: string[],
  target: string,
  abortSignal: AbortSignal,
  options?: RipGrepOptions,
): Promise<string[] | null> {
  const state = getWindowsRipgrepPoolState()
  if (state.customFactory === null && state.defaultBrokerDisabled) {
    state.fallbackCount++
    return null
  }
  const { rgPath, rgArgs } = ripgrepCommand()
  const factory = state.customFactory ?? createDefaultWindowsRipgrepWorker
  const timeoutMs =
    options?.timeoutMs !== undefined && options.timeoutMs > 0
      ? options.timeoutMs
      : getRipgrepTimeoutMs()

  // Per-request abort controller combining caller abortSignal + request timeout.
  const reqController = new AbortController()
  let timedOut = false
  const onCallerAbort = () => {
    if (!reqController.signal.aborted) {
      reqController.abort(abortSignal.reason)
    }
  }
  if (abortSignal.aborted) {
    if (isInterruptAbortReason(abortSignal.reason)) {
      return []
    }
    const abortErr = new Error('The operation was aborted')
    abortErr.name = 'AbortError'
    throw abortErr
  }
  abortSignal.addEventListener('abort', onCallerAbort, { once: true })
  const timeoutTimer = setTimeout(() => {
    timedOut = true
    if (!reqController.signal.aborted) {
      const timeoutErr = new Error(`ripgrep timed out after ${timeoutMs}ms`)
      timeoutErr.name = 'TimeoutError'
      reqController.abort(timeoutErr)
    }
  }, timeoutMs)
  timeoutTimer.unref?.()

  let releaseSlot: (() => void) | null = null
  let worker: WindowsRipgrepWorkerTransport | null = null
  try {
    releaseSlot = await acquireWindowsRipgrepSlot(state, reqController.signal)

    worker = state.worker
    if (worker === null || !worker.isAlive() || state.workerRgPath !== rgPath) {
      if (worker !== null) {
        worker.dispose()
        state.worker = null
      }
      worker = factory(rgPath, rgArgs)
      if (worker === null) {
        if (state.customFactory === null) {
          state.defaultBrokerDisabled = true
        }
        state.fallbackCount++
        return null
      }
      state.worker = worker
      state.workerRgPath = rgPath
      state.spawnCount++
      if (state.unregisterCleanup === null) {
        state.unregisterCleanup = registerCleanup(() => {
          disposeWindowsRipgrepPool()
        })
      }
    } else {
      state.reuseCount++
    }
    state.lastUsedAt = Date.now()
    scheduleWindowsRipgrepIdleDispose(state)

    const res = await worker.run(
      { args, target, cwd: options?.cwd, rgPath, rgArgs },
      reqController.signal,
    )
    if (res.code === 0) {
      if (options?.rejectOnPartial && res.stdout.length >= MAX_BUFFER_SIZE) {
        throw new RipgrepTimeoutError(
          'Ripgrep output exceeded the output buffer and was truncated.',
          [],
        )
      }
      return res.stdout
        .trim()
        .split('\n')
        .map(line => line.replace(/\r$/, ''))
        .filter(Boolean)
    }
    if (res.code === 1) {
      return []
    }
    if (
      options?.rejectOnInputError &&
      res.code === 2 &&
      RIPGREP_INPUT_ERROR_RE.test(res.stderr)
    ) {
      throw new RipgrepUsageError(res.stderr)
    }
    // Fall back to direct ripGrepRaw on unexpected worker failure codes
    state.fallbackCount++
    return null
  } catch (err) {
    if (timedOut) {
      if (options?.rejectOnPartial) {
        throw new RipgrepTimeoutError(
          `Ripgrep listing is incomplete: it timed out after ${timeoutMs}ms.`,
          [],
        )
      }
      return []
    }
    if (abortSignal.aborted && isInterruptAbortReason(abortSignal.reason)) {
      return []
    }
    if (
      err instanceof RipgrepTimeoutError ||
      err instanceof RipgrepUsageError ||
      (err instanceof Error && err.name === 'AbortError')
    ) {
      throw err
    }
    // Dispose unhealthy worker and fall back cleanly to one-shot ripGrepRaw
    if (worker !== null && state.worker === worker) {
      worker.dispose()
      state.worker = null
      state.workerRgPath = null
    }
    if (state.customFactory === null) {
      state.defaultBrokerDisabled = true
    }
    state.fallbackCount++
    return null
  } finally {
    clearTimeout(timeoutTimer)
    abortSignal.removeEventListener('abort', onCallerAbort)
    releaseSlot?.()
  }
}

export function getWindowsRipgrepPoolStats(): WindowsRipgrepPoolStats {
  const state = getWindowsRipgrepPoolState()
  return {
    spawnCount: state.spawnCount,
    reuseCount: state.reuseCount,
    fallbackCount: state.fallbackCount,
    active: state.worker !== null && state.worker.isAlive(),
    lastUsedAt: state.lastUsedAt,
  }
}

export function setWindowsRipgrepWorkerFactoryForTesting(
  factory: WindowsRipgrepWorkerFactory | null,
  platformOverride: NodeJS.Platform | 'windows' | null = null,
): void {
  const state = getWindowsRipgrepPoolState()
  disposeWindowsRipgrepPool()
  state.customFactory = factory
  state.platformOverrideForTesting = platformOverride
}

export function resetWindowsRipgrepPoolForTesting(): void {
  const state = getWindowsRipgrepPoolState()
  disposeWindowsRipgrepPool()
  state.defaultBrokerDisabled = false
  state.spawnCount = 0
  state.reuseCount = 0
  state.fallbackCount = 0
  state.lastUsedAt = null
  state.customFactory = null
  state.platformOverrideForTesting = null
}

import { readFile } from 'fs/promises'
import {
  execFileNoThrowWithCwd,
  execSyncWithDefaults_DEPRECATED,
} from './execFileNoThrow.js'
import { logForDebugging } from './debug.js'
import { isEnvTruthy } from './envUtils.js'
import { getErrnoCode } from './errors.js'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'

// This file contains platform-agnostic implementations of common `ps` type commands.
// When adding new code to this file, make sure to handle:
// - Win32, as `ps` within cygwin and WSL may not behave as expected, particularly when attempting to access processes on the host.
// - Unix vs BSD-style `ps` have different options.

// ---------------------------------------------------------------------------
// densable 2.1.221 win32-proc-times (B8c / Aao / j8c / BMt / JWg / ies)
// kernel32 GetProcessTimes via bun:ffi; PowerShell only as fallback.
// ---------------------------------------------------------------------------

/** densable `zWg` — PROCESS_QUERY_INFORMATION */
const PROCESS_QUERY_INFORMATION = 4096
/** densable `VWg` — FILETIME (100ns since 1601) → Unix epoch offset */
const FILETIME_UNIX_EPOCH_DIFF = 116444736000000000n

type Kernel32ProcTimes = {
  OpenProcess: (
    desiredAccess: number,
    inheritHandle: number,
    processId: number,
  ) => unknown
  GetProcessTimes: (
    handle: unknown,
    creationTime: Uint8Array,
    exitTime: Uint8Array,
    kernelTime: Uint8Array,
    userTime: Uint8Array,
  ) => number
  CloseHandle: (handle: unknown) => number
}

type GenericProcessUtilsHostState = {
  /** densable `p7r` — undefined not tried, null failed, else symbols */
  kernel32Symbols: Kernel32ProcTimes | null | undefined
  /** densable `GWg` — force-disable FFI path (tests) */
  win32ProcTimesFfiDisabled: boolean
  /** densable `YId` / `OMn` — memoized own process start identity. */
  ownProcStartToken: string | undefined
}

const genericProcessUtilsHostSlot = new HostSlot<GenericProcessUtilsHostState>(
  () => ({
    kernel32Symbols: undefined,
    win32ProcTimesFfiDisabled: false,
    ownProcStartToken: undefined,
  }),
)

function getGenericProcessUtilsHostState(): GenericProcessUtilsHostState {
  return genericProcessUtilsHostSlot.of(getBootstrapSessionHost())
}

/**
 * Gold 334 (#80/#264): guard Windows `bun:ffi` `dlopen('kernel32.dll')` on
 * company PCs and machines running EDR / Exploit Guard / WDAC security
 * software where RWX JIT FFI trampolines can cause a native crash or silent
 * termination shortly after startup. Resolves the canonical System32 path
 * instead of an unqualified DLL name and respects explicit/detected disable
 * flags.
 */
export function resolveWin32Kernel32Path(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const rawRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows'
  const cleanRoot = /^[A-Za-z]:\\Windows$/i.test(rawRoot.trim())
    ? rawRoot.trim()
    : 'C:\\Windows'
  return `${cleanRoot}\\System32\\kernel32.dll`
}

export function isWin32FfiBlockedBySecurityEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    isEnvTruthy(env.CLAUDE_CODE_DISABLE_WIN32_FFI) ||
    isEnvTruthy(env.BUN_DISABLE_FFI) ||
    isEnvTruthy(env.CLAUDE_CODE_SAFE_WINDOWS_STARTUP)
  )
}

/**
 * densable `B8c` — lazy-load kernel32 OpenProcess/GetProcessTimes/CloseHandle.
 * Returns null when not win32, FFI is disabled/blocked by Windows security
 * software guard (#80/#264), or bun:ffi unavailable.
 */
function loadKernel32ProcTimes(): Kernel32ProcTimes | null {
  const hostState = getGenericProcessUtilsHostState()
  if (hostState.kernel32Symbols !== undefined) return hostState.kernel32Symbols
  if (
    process.platform !== 'win32' ||
    hostState.win32ProcTimesFfiDisabled ||
    isWin32FfiBlockedBySecurityEnv()
  ) {
    hostState.kernel32Symbols = null
    return null
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffi = require('bun:ffi') as typeof import('bun:ffi')
    hostState.kernel32Symbols = ffi.dlopen(resolveWin32Kernel32Path(), {
      OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'ptr' },
      GetProcessTimes: {
        args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
      },
      CloseHandle: { args: ['ptr'], returns: 'i32' },
    }).symbols as Kernel32ProcTimes
    logForDebugging('[win32-proc-times] bun:ffi loaded, using procStartFt')
  } catch (e) {
    logForDebugging(
      `[win32-proc-times] bun:ffi unavailable, falling back to spawn: ${
        e instanceof Error ? e.message : String(e)
      }`,
    )
    hostState.kernel32Symbols = null
  }
  return hostState.kernel32Symbols
}

/** densable `BMt` — FFI path usable? */
export function isWin32ProcTimesFfiAvailable(): boolean {
  return (
    !getGenericProcessUtilsHostState().win32ProcTimesFfiDisabled &&
    loadKernel32ProcTimes() !== null
  )
}

/**
 * densable `Aao` — raw creation FILETIME as BigUint64 (100ns ticks since 1601).
 * Undefined on non-win32 / bad pid / OpenProcess/GetProcessTimes fail.
 */
export function getWin32CreationFileTime(pid: number): bigint | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  const t = loadKernel32ProcTimes()
  if (t == null) return undefined
  const handle = t.OpenProcess(PROCESS_QUERY_INFORMATION, 0, pid)
  if (!handle) return undefined
  try {
    const creation = new Uint8Array(8)
    const exit = new Uint8Array(8)
    const kernel = new Uint8Array(8)
    const user = new Uint8Array(8)
    // densable: GetProcessTimes returns 0 on failure
    if (t.GetProcessTimes(handle, creation, exit, kernel, user) === 0) {
      return undefined
    }
    return new DataView(creation.buffer).getBigUint64(0, true)
  } catch {
    return undefined
  } finally {
    t.CloseHandle(handle)
  }
}

/** densable `j8c` — FILETIME → Unix epoch ms */
export function fileTimeToUnixMs(fileTime: bigint): number {
  return Number((fileTime - FILETIME_UNIX_EPOCH_DIFF) / 10000n)
}

/**
 * densable `X6g`/`qWg` threshold — separates FILETIME (~1e17) from
 * .NET DateTime.Ticks (~6e17) so cross-format identity can match.
 */
const PROC_START_FORMAT_THRESHOLD = 300000000000000000

export type ProcessStartIdentityFields = {
  procStart?: string
  procStartFt?: string
}

/**
 * densable `UHt`/`jMt` — place identity into procStart vs procStartFt
 * based on whether kernel32 FFI is active (BMt).
 */
export function buildProcessStartIdentityFields(
  identity: string | undefined,
): ProcessStartIdentityFields {
  if (identity === undefined) return {}
  if (isWin32ProcTimesFfiAvailable()) {
    return { procStartFt: identity }
  }
  return { procStart: identity }
}

/**
 * densable `AFe`/`kUe` — pick the live identity field from a lock/record.
 * When FFI is on: only `procStartFt` is valid; a defined `procStart` yields void
 * (legacy PowerShell stamp while BMt is true → no identity).
 */
export function pickProcessStartIdentity(fields: {
  procStart?: unknown
  procStartFt?: unknown
}): unknown {
  if (isWin32ProcTimesFfiAvailable()) {
    return fields.procStart !== undefined ? undefined : fields.procStartFt
  }
  return fields.procStart
}

/**
 * densable `X6g`/`qWg` — cross-format numeric identity (FILETIME ↔ Ticks).
 */
export function isCrossFormatProcessStartMatch(
  a: unknown,
  b: unknown,
): boolean {
  if (!isWin32ProcTimesFfiAvailable()) return false
  const r = Number(a)
  const n = Number(b)
  return (
    Number.isFinite(r) &&
    Number.isFinite(n) &&
    r > PROC_START_FORMAT_THRESHOLD !== n > PROC_START_FORMAT_THRESHOLD
  )
}

/**
 * densable `Yzc`/`z8c` — identity still matches when current is undefined
 * (ps race), equal, or cross-format FILETIME/Ticks pair on win32 FFI.
 */
export function processStartIdentityEquals(
  expected: unknown,
  current: unknown,
): boolean {
  return (
    current === undefined ||
    current === expected ||
    isCrossFormatProcessStartMatch(expected, current)
  )
}

/** Test seam: reset lazy FFI + optional force-disable (densable GWg). */
export function _resetWin32ProcTimesForTesting(opts?: {
  disableFfi?: boolean
}): void {
  const hostState = getGenericProcessUtilsHostState()
  hostState.kernel32Symbols = undefined
  hostState.win32ProcTimesFfiDisabled = opts?.disableFfi === true
}

/** Test seam: reset densable `OMn` own-procStart memo. */
export function _resetOwnProcStartForTesting(): void {
  getGenericProcessUtilsHostState().ownProcStartToken = undefined
}

/**
 * Check if a process with the given PID is running (signal 0 probe).
 *
 * PID ≤ 1 returns false (0 is current process group, 1 is init).
 *
 * Note: `process.kill(pid, 0)` throws EPERM when the process exists but is
 * owned by another user. This reports such processes as NOT running, which
 * is conservative for lock recovery (we won't steal a live lock).
 */
export function isProcessRunning(pid: number): boolean {
  if (pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** densable `Z` — Windows/POSIX pid_t upper bound used by `$ee`. */
const MAX_PROCESS_PID = 2147483647

/** densable `X` / `$Ac` — pid is a real integer in (1, Z]. */
function isCountableProcessPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid <= MAX_PROCESS_PID
}

/**
 * densable `$ee` / `Se` @206014160.
 * Gone only on ESRCH. Invalid pid / alive / EPERM → false (not gone).
 * Not `!isProcessRunning`: that treats EPERM and pid≤1 as gone.
 */
export function isProcessGone(pid: number): boolean {
  if (!isCountableProcessPid(pid)) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return getErrnoCode(error) === 'ESRCH'
  }
}

/**
 * densable `JWg` / Ex — process start identity token.
 * - win32 + kernel32 FFI: FILETIME creation ticks as decimal string (`procStartFt`)
 * - win32 fallback: PowerShell `Win32_Process.CreationDate.Ticks`
 * - unix: raw `ps -o lstart=` (LC_ALL=C TZ=UTC)
 */
export async function getProcessLstartString(
  pid: number,
): Promise<string | undefined> {
  if (pid <= 1) return undefined
  if (process.platform === 'win32') {
    try {
      if (isWin32ProcTimesFfiAvailable()) {
        const ft = getWin32CreationFileTime(pid)
        return ft === undefined ? undefined : ft.toString()
      }
      const result = await execFileNoThrowWithCwd(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-OutputFormat',
          'Text',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.Ticks`,
        ],
        { timeout: 1000 },
      )
      if (result.code === 0 && result.stdout?.trim()) {
        return result.stdout.trim()
      }
      return undefined
    } catch {
      return undefined
    }
  }
  try {
    const result = await execFileNoThrowWithCwd(
      'ps',
      ['-o', 'lstart=', '-p', String(pid)],
      {
        timeout: 1000,
        env: {
          ...process.env,
          LC_ALL: 'C',
          TZ: 'UTC',
        },
      },
    )
    if (result.code !== 0 || !result.stdout?.trim()) return undefined
    return result.stdout.trim()
  } catch {
    return undefined
  }
}

/**
 * densable `ies` / Dmi — process creation time as Unix epoch ms.
 * win32: kernel32 FILETIME (preferred) or PowerShell DateTimeOffset ms.
 * unix: parse `ps -o lstart=` as UTC.
 */
export async function getProcessStartTimeMs(
  pid: number,
): Promise<number | null> {
  if (pid <= 1) return null
  if (process.platform === 'win32') {
    try {
      if (isWin32ProcTimesFfiAvailable()) {
        const ft = getWin32CreationFileTime(pid)
        return ft === undefined ? null : fileTimeToUnixMs(ft)
      }
      const result = await execFileNoThrowWithCwd(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-OutputFormat',
          'Text',
          '-Command',
          `[DateTimeOffset]::new((Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate).ToUnixTimeMilliseconds()`,
        ],
        { timeout: 1000 },
      )
      const ms = Number(result.stdout?.trim())
      return result.code === 0 && Number.isFinite(ms) ? ms : null
    } catch {
      return null
    }
  }
  const lstart = await getProcessLstartString(pid)
  if (lstart === undefined) return null
  const ms = Date.parse(`${lstart} UTC`)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Gold `pje` — alias for `getProcessStartTimeMs`.
 */
export const getProcessCreationTimeMsAsync = getProcessStartTimeMs

/**
 * Gold `plt` — synchronous process start identity (`lstart` on Unix,
 * kernel32 FILETIME on win32 when FFI is available).
 */
export function getProcessStartTime(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  if (process.platform === 'win32') {
    if (isWin32ProcTimesFfiAvailable()) {
      const ft = getWin32CreationFileTime(pid)
      return ft === undefined ? undefined : ft.toString()
    }
    return undefined
  }
  try {
    const out = execSyncWithDefaults_DEPRECATED(
      `LC_ALL=C TZ=UTC ps -o lstart= -p ${pid}`,
      { timeout: 1000 },
    )
    return out ? out.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * Gold `uqr` — synchronous process identity match (returns true when expected
 * is undefined, current is undefined, equal, or win32 cross-format).
 */
export function isSameProcess(
  pid: number,
  expectedStartTime: string | undefined,
): boolean {
  if (expectedStartTime === undefined) return true
  return processStartIdentityEquals(expectedStartTime, getProcessStartTime(pid))
}

/**
 * Gold `S_` — proven same process (strict check, returns undefined if live
 * process start time could not be read).
 */
export async function provenSameProcessAsync(
  pid: number,
  expectedStartTime: string,
): Promise<boolean | undefined> {
  const current = await getProcessLstartString(pid)
  return current === undefined ? undefined : expectedStartTime === current
}

/**
 * Gold `oye` — send SIGTERM to the first killable target in `pids`, then
 * schedule an unref'd SIGKILL after 5s guarded by `isSameProcess`.
 */
export function sigtermThenKill(
  pids: number[],
  expectedStartTime?: string,
  sigkillDelayMs = 5000,
): boolean {
  const valid = pids.filter(pid => Math.abs(pid) > 1)
  for (const pid of valid) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      continue
    }
    setTimeout(
      (targetPid: number, checkPid: number, startTime?: string) => {
        if (!isSameProcess(checkPid, startTime)) return
        try {
          process.kill(targetPid, 'SIGKILL')
        } catch {
          // Process already exited
        }
      },
      sigkillDelayMs,
      pid,
      Math.abs(valid[0]!),
      expectedStartTime,
    ).unref()
    return true
  }
  return false
}

/**
 * densable zU / nU / iB — identity still matches when expected is undefined,
 */
export async function processLstartMatches(
  pid: number,
  expectedLstart: string | undefined,
): Promise<boolean> {
  if (expectedLstart === undefined) return true
  const current = await getProcessLstartString(pid)
  return processStartIdentityEquals(expectedLstart, current)
}

/** densable `n$` — alias used by bridge-pointer occupancy / crash-reuse. */
export const isSameProcessAsync = processLstartMatches

/**
 * densable `ife` — own process start identity, memoized (`OMn.token??OMn.set`).
 * `undefined` is not cached (`??` retries) so a transient `ps` miss can recover.
 */
export async function ownProcStartAsync(): Promise<string | undefined> {
  const hostState = getGenericProcessUtilsHostState()
  return (
    hostState.ownProcStartToken ??
    (hostState.ownProcStartToken = await getProcessLstartString(process.pid))
  )
}

/**
 * Official Klr portable — SIGTERM only when identity still matches.
 * - If procStart set: require current lstart === procStart (skip when recycled).
 * - Else if startTimeTicks set: official xen is a null stub; `null !== ticks`
 *   is always true → official returns without kill for ticks-only. Portable:
 *   same (no kill on ticks-only until xen is real).
 * - Else (no identity): official returns without kill (`else return`).
 * Returns true if SIGTERM was attempted.
 */
export async function killPidIfIdentityMatches(
  pid: number,
  opts?: {
    procStart?: string
    startTimeTicks?: number
    signal?: NodeJS.Signals | number
  },
): Promise<boolean> {
  if (pid <= 1) return false
  const procStart = opts?.procStart
  const startTimeTicks = opts?.startTimeTicks
  if (procStart !== undefined) {
    const current = await getProcessLstartString(pid)
    // densable: if await Ex(e,{skipCache:!0}) !== r return (no kill).
    // undefined current (ps fail) !== expected → no kill.
    // Cross-format FILETIME/Ticks still counts as match (qWg/X6g).
    if (current === undefined) return false
    if (
      current !== procStart &&
      !isCrossFormatProcessStartMatch(procStart, current)
    ) {
      return false
    }
  } else if (startTimeTicks !== undefined) {
    // Official xen returns null; null !== ticks → no kill.
    return false
  } else {
    // Official: else return (no identity → no SIGTERM).
    return false
  }
  try {
    process.kill(pid, opts?.signal ?? 'SIGTERM')
    return true
  } catch {
    return false
  }
}

/**
 * Gold 334 (#438): parse the parent PID (field 4) from Linux `/proc/<pid>/stat`.
 * Handles process `comm` names containing spaces or parentheses by anchoring
 * on the last `)`.
 */
export function parseProcStatPpid(statContent: string): number | null {
  const closeParen = statContent.lastIndexOf(')')
  if (closeParen === -1) return null
  const fields = statContent
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/)
  // After `)`, fields[0] is state (e.g. 'S'), fields[1] is ppid
  if (fields.length < 2) return null
  const ppid = Number.parseInt(fields[1]!, 10)
  return Number.isSafeInteger(ppid) && ppid >= 0 ? ppid : null
}

/**
 * Gold 334 (#438): walk parent PIDs directly via `/proc/<pid>/stat` on Linux
 * so `/ide` and auto-connect work on minimal Linux hosts with no `ps` installed.
 */
export async function getAncestorPidsFromProcFs(
  pid: string | number,
  maxDepth = 10,
  readStat: (p: number) => Promise<string> = p =>
    readFile(`/proc/${p}/stat`, 'utf8'),
): Promise<number[]> {
  let currentPid = typeof pid === 'number' ? pid : Number.parseInt(pid, 10)
  if (!Number.isSafeInteger(currentPid) || currentPid <= 1) {
    return []
  }
  const ancestors: number[] = []
  const visited = new Set<number>([currentPid])
  for (let i = 0; i < maxDepth; i++) {
    let content: string
    try {
      content = await readStat(currentPid)
    } catch {
      break
    }
    const ppid = parseProcStatPpid(content)
    if (ppid === null || ppid <= 1 || visited.has(ppid)) {
      break
    }
    visited.add(ppid)
    ancestors.push(ppid)
    currentPid = ppid
  }
  return ancestors
}

/**
 * Gold 334 (#438): walk process + ancestor command lines via `/proc/<pid>/cmdline`
 * + `/proc/<pid>/stat` on Linux when `ps` is absent.
 */
export async function getAncestorCommandsFromProcFs(
  pid: string | number,
  maxDepth = 10,
  readStat: (p: number) => Promise<string> = p =>
    readFile(`/proc/${p}/stat`, 'utf8'),
  readCmdline: (p: number) => Promise<string> = p =>
    readFile(`/proc/${p}/cmdline`, 'utf8'),
): Promise<string[]> {
  let currentPid = typeof pid === 'number' ? pid : Number.parseInt(pid, 10)
  if (!Number.isSafeInteger(currentPid) || currentPid <= 0) {
    return []
  }
  const commands: string[] = []
  const visited = new Set<number>()
  for (let i = 0; i < maxDepth; i++) {
    if (visited.has(currentPid)) break
    visited.add(currentPid)
    try {
      const raw = await readCmdline(currentPid)
      const cmd = raw.replace(/\0+/g, ' ').trim()
      if (cmd) commands.push(cmd)
    } catch {
      // process may not expose cmdline
    }
    let statContent: string
    try {
      statContent = await readStat(currentPid)
    } catch {
      break
    }
    const ppid = parseProcStatPpid(statContent)
    if (ppid === null || ppid <= 1) {
      break
    }
    currentPid = ppid
  }
  return commands
}

/**
 * Gets the ancestor process chain for a given process (up to maxDepth levels)
 * @param pid - The starting process ID
 * @param maxDepth - Maximum number of ancestors to fetch (default: 10)
 * @returns Array of ancestor PIDs from immediate parent to furthest ancestor
 */
export async function getAncestorPidsAsync(
  pid: string | number,
  maxDepth = 10,
): Promise<number[]> {
  if (process.platform === 'win32') {
    // For Windows, use a PowerShell script that walks the process tree
    const script = `
      $pid = ${String(pid)}
      $ancestors = @()
      for ($i = 0; $i -lt ${maxDepth}; $i++) {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$pid" -ErrorAction SilentlyContinue
        if (-not $proc -or -not $proc.ParentProcessId -or $proc.ParentProcessId -eq 0) { break }
        $pid = $proc.ParentProcessId
        $ancestors += $pid
      }
      $ancestors -join ','
    `.trim()

    const result = await execFileNoThrowWithCwd(
      'powershell.exe',
      ['-NoProfile', '-Command', script],
      { timeout: 3000 },
    )
    if (result.code !== 0 || !result.stdout?.trim()) {
      return []
    }
    return result.stdout
      .trim()
      .split(',')
      .filter(Boolean)
      .map(p => parseInt(p, 10))
      .filter(p => !isNaN(p))
  }

  // Gold 334 (#438): on Linux, walk `/proc/<pid>/stat` directly so `/ide` and
  // auto-connect work even when `ps` is not installed (e.g. minimal containers).
  if (process.platform === 'linux') {
    const procAncestors = await getAncestorPidsFromProcFs(pid, maxDepth)
    if (procAncestors.length > 0) {
      return procAncestors
    }
  }

  // For Unix (macOS, BSD, or Linux fallback when /proc is restricted), use sh + ps
  const script = `pid=${String(pid)}; for i in $(seq 1 ${maxDepth}); do ppid=$(ps -o ppid= -p $pid 2>/dev/null | tr -d ' '); if [ -z "$ppid" ] || [ "$ppid" = "0" ] || [ "$ppid" = "1" ]; then break; fi; echo $ppid; pid=$ppid; done`

  const result = await execFileNoThrowWithCwd('sh', ['-c', script], {
    timeout: 3000,
  })
  if (result.code !== 0 || !result.stdout?.trim()) {
    return []
  }
  return result.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(p => parseInt(p, 10))
    .filter(p => !isNaN(p))
}

/**
 * Gets the command line for a given process
 * @param pid - The process ID to get the command for
 * @returns The command line string, or null if not found
 * @deprecated Use getAncestorCommandsAsync instead
 */
export function getProcessCommand(pid: string | number): string | null {
  try {
    const pidStr = String(pid)
    const command =
      process.platform === 'win32'
        ? `powershell.exe -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \\"ProcessId=${pidStr}\\").CommandLine"`
        : `ps -o command= -p ${pidStr}`

    const result = execSyncWithDefaults_DEPRECATED(command, { timeout: 1000 })
    return result ? result.trim() : null
  } catch {
    return null
  }
}

/**
 * Gets the command lines for a process and its ancestors in a single call
 * @param pid - The starting process ID
 * @param maxDepth - Maximum depth to traverse (default: 10)
 * @returns Array of command strings for the process chain
 */
export async function getAncestorCommandsAsync(
  pid: string | number,
  maxDepth = 10,
): Promise<string[]> {
  if (process.platform === 'win32') {
    // For Windows, use a PowerShell script that walks the process tree and collects commands
    const script = `
      $currentPid = ${String(pid)}
      $commands = @()
      for ($i = 0; $i -lt ${maxDepth}; $i++) {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$currentPid" -ErrorAction SilentlyContinue
        if (-not $proc) { break }
        if ($proc.CommandLine) { $commands += $proc.CommandLine }
        if (-not $proc.ParentProcessId -or $proc.ParentProcessId -eq 0) { break }
        $currentPid = $proc.ParentProcessId
      }
      $commands -join [char]0
    `.trim()

    const result = await execFileNoThrowWithCwd(
      'powershell.exe',
      ['-NoProfile', '-Command', script],
      { timeout: 3000 },
    )
    if (result.code !== 0 || !result.stdout?.trim()) {
      return []
    }
    return result.stdout.split('\0').filter(Boolean)
  }

  if (process.platform === 'linux') {
    const procCmds = await getAncestorCommandsFromProcFs(pid, maxDepth)
    if (procCmds.length > 0) {
      return procCmds
    }
  }

  // For Unix, use a shell command that walks up the process tree and collects commands
  // Using null byte as separator to handle commands with newlines
  const script = `currentpid=${String(pid)}; for i in $(seq 1 ${maxDepth}); do cmd=$(ps -o command= -p $currentpid 2>/dev/null); if [ -n "$cmd" ]; then printf '%s\\0' "$cmd"; fi; ppid=$(ps -o ppid= -p $currentpid 2>/dev/null | tr -d ' '); if [ -z "$ppid" ] || [ "$ppid" = "0" ] || [ "$ppid" = "1" ]; then break; fi; currentpid=$ppid; done`

  const result = await execFileNoThrowWithCwd('sh', ['-c', script], {
    timeout: 3000,
  })
  if (result.code !== 0 || !result.stdout?.trim()) {
    return []
  }
  return result.stdout.split('\0').filter(Boolean)
}

/**
 * Gets the child process IDs for a given process
 * @param pid - The parent process ID
 * @returns Array of child process IDs as numbers
 */
export function getChildPids(pid: string | number): number[] {
  try {
    const pidStr = String(pid)
    const command =
      process.platform === 'win32'
        ? `powershell.exe -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \\"ParentProcessId=${pidStr}\\").ProcessId"`
        : `pgrep -P ${pidStr}`

    const result = execSyncWithDefaults_DEPRECATED(command, { timeout: 1000 })
    if (!result) {
      return []
    }
    return result
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(p => parseInt(p, 10))
      .filter(p => !isNaN(p))
  } catch {
    return []
  }
}

/**
 * Official dPu — attach git status porcelain to auto-mode classifier context
 * for Bash/PowerShell when the command is destructive (gitStatusType) or
 * upload-related (gitStatusUploads). Portable subset of 2.1.207.
 */

import { execFileNoThrowWithCwd } from '../execFileNoThrow.js'
import { getCwd } from '../cwd.js'
import { getPlatform } from '../platform.js'
import {
  countGitStatusPorcelain,
  isGitStatusEnrichmentEnabled,
  resolveGitStatusTruncationLimit,
  resolveGitStatusType,
  resolveGitStatusUploads,
  truncateGitStatusLines,
} from './autoModeFlags.js'

/** Official 2.1.349 (#422) diagnostic when git comes from Cygwin/MSYS2/WSL on Windows. */
export const CYGWIN_MSYS2_GIT_MAN_PATH_WARNING =
  "git --man-path didn't print a Windows path, and a repository's config can't be checked with a git from Cygwin, MSYS2 or WSL (put Git for Windows first on PATH)"

const CYGWIN_MSYS2_GIT_PATH_RE =
  /(?:^|[/\\])(?:cygwin(?:64|32)?|msys(?:64|32|2)?)(?:[/\\]|$)|^\/(?:usr\/)?bin\/git(?:\.exe)?$|^\/cygdrive\/|^\\\\wsl(?:\$|\.localhost)\\/i

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[/\\]/

/**
 * Official 2.1.349 (#422): Detect whether a resolved `git` executable path on
 * Windows comes from Cygwin, MSYS2, or WSL (e.g. `/usr/bin/git`,
 * `C:\cygwin64\bin\git.exe`, `C:\msys64\usr\bin\git.exe`) rather than Git for
 * Windows (`C:\Program Files\Git\cmd\git.exe`).
 */
export function isCygwinOrMsys2GitPath(gitPath: string): boolean {
  const trimmed = gitPath.trim()
  if (!trimmed) return false
  return CYGWIN_MSYS2_GIT_PATH_RE.test(trimmed)
}

/**
 * Official 2.1.349 (#422): Git for Windows prints a Windows drive path from
 * `git --man-path` (e.g. `C:/Program Files/Git/mingw64/share/man`), whereas
 * Cygwin, MSYS2, and WSL git print a POSIX path (e.g. `/usr/share/man`).
 */
export function isWindowsGitManPathOutput(manPathOutput: string): boolean {
  const firstLine = manPathOutput.split(/\r?\n/, 1)[0]?.trim() ?? ''
  return WINDOWS_DRIVE_PATH_RE.test(firstLine)
}

export type CygwinOrMsys2GitCheckResult = {
  isCygwinOrMsys2: boolean
  reason?: 'path' | 'man_path'
  warning?: string
}

/**
 * Official 2.1.349 (#422): Determine on Windows whether `git` comes from
 * Cygwin, MSYS2, or WSL so auto mode can fail safe and assume uncommitted work.
 */
export async function detectCygwinOrMsys2Git(opts?: {
  platform?: string
  gitPath?: string
  cwd?: string
  signal?: AbortSignal
  execGitManPath?: () => Promise<string | null>
}): Promise<CygwinOrMsys2GitCheckResult> {
  const platform = opts?.platform ?? getPlatform()
  if (platform !== 'windows' && platform !== 'win32') {
    return { isCygwinOrMsys2: false }
  }
  if (opts?.gitPath && isCygwinOrMsys2GitPath(opts.gitPath)) {
    return {
      isCygwinOrMsys2: true,
      reason: 'path',
      warning: CYGWIN_MSYS2_GIT_MAN_PATH_WARNING,
    }
  }
  let manPathOutput: string | null = null
  if (opts?.execGitManPath) {
    manPathOutput = await opts.execGitManPath()
  } else {
    const exe = opts?.gitPath || 'git'
    const res = await execFileNoThrowWithCwd(exe, ['--man-path'], {
      cwd: opts?.cwd ?? getCwd(),
      timeout: 2000,
      maxBuffer: 64_000,
      abortSignal: opts?.signal,
      preserveOutputOnError: false,
    })
    if (res.code === 0) {
      manPathOutput = res.stdout ?? ''
    }
  }
  if (manPathOutput !== null && !isWindowsGitManPathOutput(manPathOutput)) {
    return {
      isCygwinOrMsys2: true,
      reason: 'man_path',
      warning: CYGWIN_MSYS2_GIT_MAN_PATH_WARNING,
    }
  }
  return { isCygwinOrMsys2: false }
}

/** Official ADg — git add/stage/commit/push (upload-related). */
const GIT_UPLOAD_RE = /\bgit\s+(?:add|stage|commit|push)\b/i

/**
 * Official wDg destructive categories (portable regex subset of qtt tags).
 * When gitStatusType is on, these commands get staged/modified/untracked counts.
 */
const DESTRUCTIVE_GIT_OR_RM_RE =
  /\b(?:git\s+(?:reset\s+--hard|checkout\s+\.|restore\s+\.|clean\s+-[a-zA-Z]*f)|rm\s+-[a-zA-Z]*[rf]|Remove-Item\s+.*-Recurse|Clear-Content\b)/i

export type AutoModeGitStatusPayload =
  | { clean: true }
  | {
      staged: number
      modified: number
      untracked: number
      assumedUncommitted?: true
      warning?: string
    }
  | { porcelain: string; assumedUncommitted?: true; warning?: string }

export function isGitUploadCommand(command: string): boolean {
  const sample = command.length > 10_000 ? command.slice(0, 10_000) : command
  return GIT_UPLOAD_RE.test(sample)
}

export function isDestructiveGitOrRmCommand(command: string): boolean {
  return DESTRUCTIVE_GIT_OR_RM_RE.test(command)
}

/**
 * Official dPu(toolName, input, abortSignal) — returns null when disabled or
 * inapplicable. Only Bash / PowerShell with a string `command` are considered.
 *
 * Official 2.1.349 (#422): on Windows, when `git` comes from Cygwin or MSYS2,
 * assume uncommitted work instead of trusting a potentially broken status check.
 */
export async function fetchAutoModeGitStatus(
  toolName: string,
  toolInput: unknown,
  signal?: AbortSignal,
  opts?: {
    platform?: string
    gitPath?: string
    cwd?: string
    execGitManPath?: () => Promise<string | null>
  },
): Promise<AutoModeGitStatusPayload | null> {
  try {
    if (!isGitStatusEnrichmentEnabled()) return null
    if (toolName !== 'Bash' && toolName !== 'PowerShell') return null
    if (
      toolInput === null ||
      typeof toolInput !== 'object' ||
      !('command' in toolInput) ||
      typeof (toolInput as { command: unknown }).command !== 'string'
    ) {
      return null
    }
    const command = (toolInput as { command: string }).command
    const typeOn = resolveGitStatusType().value
    const uploadsOn = resolveGitStatusUploads().value
    const wantType = typeOn && isDestructiveGitOrRmCommand(command)
    const wantUploads = uploadsOn && isGitUploadCommand(command)
    if (!wantType && !wantUploads) return null

    const cwd = opts?.cwd ?? getCwd()

    // Official 2.1.349 (#422): On Windows, assume uncommitted work when git
    // comes from Cygwin or MSYS2 rather than Git for Windows.
    const cygwinCheck = await detectCygwinOrMsys2Git({
      platform: opts?.platform,
      gitPath: opts?.gitPath,
      cwd,
      signal,
      execGitManPath: opts?.execGitManPath,
    })
    if (cygwinCheck.isCygwinOrMsys2) {
      if (wantUploads) {
        return {
          porcelain:
            ' M (assumed uncommitted work: Cygwin/MSYS2 git — put Git for Windows first on PATH)',
          assumedUncommitted: true,
          warning: cygwinCheck.warning,
        }
      }
      return {
        staged: 0,
        modified: 1,
        untracked: 0,
        assumedUncommitted: true,
        warning: cygwinCheck.warning,
      }
    }
    // densable 2.1.236: always force --untracked-files=all|normal so
    // status.showUntrackedFiles=no cannot hide untracked from auto-mode.
    const args = [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'safe.bareRepository=explicit',
      '-c',
      'protocol.file.allow=never',
      '--no-optional-locks',
      'status',
      '--porcelain',
      wantUploads ? '--untracked-files=all' : '--untracked-files=normal',
    ]
    const result = await execFileNoThrowWithCwd('git', args, {
      cwd,
      timeout: 2000,
      maxBuffer: 1_000_000,
      abortSignal: signal,
      preserveOutputOnError: false,
    })
    if (result.code !== 0) return null
    const stdout = result.stdout ?? ''

    if (wantUploads) {
      if (stdout.trim() === '') {
        return wantType ? { clean: true } : null
      }
      const lines = stdout.split('\n').filter(l => l.length > 0)
      // Official: untracked first, then the rest.
      const ordered = [
        ...lines.filter(l => l.startsWith('??')),
        ...lines.filter(l => !l.startsWith('??')),
      ].join('\n')
      const limit = resolveGitStatusTruncationLimit().value
      return { porcelain: truncateGitStatusLines(ordered, limit) }
    }

    const counts = countGitStatusPorcelain(stdout)
    if (
      counts.staged === 0 &&
      counts.modified === 0 &&
      counts.untracked === 0
    ) {
      return { clean: true }
    }
    return counts
  } catch {
    return null
  }
}

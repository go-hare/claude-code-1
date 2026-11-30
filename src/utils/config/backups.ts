import { homedir } from 'os'
import { basename, dirname, join } from 'path'
import { logForDebugging } from '../debug.js'
import { getGlobalClaudeFile } from '../env.js'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import { getErrnoCode } from '../errors.js'
import { writeFileSyncAndFlush_DEPRECATED } from '../file.js'
import { getFsImplementation } from '../fsOperations.js'
import { safeParseJSON } from '../json.js'
import { stripBOM } from '../jsonRead.js'
import { getConfigHostState, leaveUnparseableFileAlone } from './hostState.js'

/**
 * Returns the directory where config backup files are stored.
 * Uses ~/.claude/backups/ to keep the home directory clean.
 */
export function getConfigBackupDir(): string {
  return join(getClaudeConfigHomeDir(), 'backups')
}

export const EMPTY_OR_NULL_RE = /^[\s\0]*$/
const MAX_BACKUP_INSPECT_BYTES = 8 * 1024 * 1024
const IMPORTANT_BACKUP_KEYS = [
  'numStartups',
  'hasCompletedOnboarding',
  'mcpServers',
  'projects',
] as const

export function formatBackupRestoreAdvice(
  file: string,
  backupPath: string,
): string {
  return `A backup file exists at: ${backupPath}\nYou can manually restore it by running: cp -f "${backupPath}" "${file}"\n`
}

/**
 * Official `gQs()` (#1657): mark the unparseable config file as left alone and
 * return user-facing recovery advice for non-interactive mode.
 */
export function getUnparseableConfigAdvice(): {
  advice: string
  advicePrinted: boolean
  backupPath: string | null | undefined
} {
  leaveUnparseableFileAlone()
  const file = getGlobalClaudeFile()
  const backupPath = getConfigHostState().startupParseErrorBackupPath
  if (backupPath != null) {
    return {
      advice: formatBackupRestoreAdvice(file, backupPath),
      advicePrinted: true,
      backupPath,
    }
  }
  return {
    advice:
      (backupPath === null ? 'No backup of this file was found.\n' : '') +
      `Fix the JSON in ${file}, or move the file aside to start with default settings.\n`,
    advicePrinted: false,
    backupPath,
  }
}

function selectBestBackupCandidate(
  candidates: string[],
  readContent: (candidate: string) => string | undefined,
  requireParseable: boolean = false,
): string | null {
  let firstOauth: string | undefined
  let firstNonEmpty: string | undefined
  let firstUnparseable: string | undefined

  for (const candidate of candidates.toReversed()) {
    const content = readContent(candidate)
    if (content === undefined || EMPTY_OR_NULL_RE.test(content)) {
      continue
    }
    if (Buffer.byteLength(content) >= MAX_BACKUP_INSPECT_BYTES) {
      return candidate
    }
    const parsed = safeParseJSON(stripBOM(content))
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      firstUnparseable ??= candidate
      continue
    }
    const record = parsed as Record<string, unknown>
    for (const key of IMPORTANT_BACKUP_KEYS) {
      const val = record[key]
      const nonEmpty =
        typeof val === 'object' && val !== null
          ? Object.keys(val).length > 0
          : Boolean(val)
      if (nonEmpty) {
        return candidate
      }
    }
    if ('oauthAccount' in record) {
      firstOauth ??= candidate
    }
    if (Object.keys(record).length > 0) {
      firstNonEmpty ??= candidate
    }
  }

  if (requireParseable) {
    return null
  }
  return firstOauth ?? firstNonEmpty ?? firstUnparseable ?? null
}

function readBackupCandidateSync(candidate: string): string | undefined {
  const fs = getFsImplementation()
  try {
    const stat = fs.statSync(candidate)
    if (!stat.isFile()) return ''
    if (stat.size === 0) return ''
    return fs.readFileSync(candidate, { encoding: 'utf-8' })
  } catch (err) {
    return getErrnoCode(err) === 'ENOENT' ? '' : undefined
  }
}

/**
 * Find the most recent non-empty, non-truncated backup file for a given config file.
 * Checks ~/.claude/backups/ first, then falls back to the legacy location
 * (next to the config file) for backwards compatibility.
 * Returns the full path to the most recent backup, or null if none exist.
 */
export function findMostRecentBackup(file: string): string | null {
  const fs = getFsImplementation()
  const fileBase = basename(file)
  const backupDir = getConfigBackupDir()

  // Check the new backup directory first
  try {
    const backups = fs
      .readdirStringSync(backupDir)
      .filter(f => f.startsWith(`${fileBase}.backup.`))
      .sort()
      .map(f => join(backupDir, f))

    const best = selectBestBackupCandidate(backups, readBackupCandidateSync)
    if (best) {
      return best
    }
  } catch {
    // Backup dir doesn't exist yet
  }

  // Fall back to legacy location (next to the config file)
  const fileDir = dirname(file)

  try {
    const backups = fs
      .readdirStringSync(fileDir)
      .filter(f => f.startsWith(`${fileBase}.backup.`))
      .sort()
      .map(f => join(fileDir, f))

    const best = selectBestBackupCandidate(backups, readBackupCandidateSync)
    if (best) {
      return best
    }

    // Check for legacy backup file (no timestamp)
    const legacyBackup = `${file}.backup`
    const legacyBest = selectBestBackupCandidate(
      [legacyBackup],
      readBackupCandidateSync,
    )
    if (legacyBest) {
      return legacyBest
    }
  } catch {
    // Ignore errors reading directory
  }

  return null
}

/**
 * Official `_Qs` (#1654): before retention cleanup deletes aged backups,
 * ensure a home that only ran `claude -p` (which skips unchanged config
 * writes) gets a fresh backup of `~/.claude.json` if no recent valid backup exists.
 */
export async function renewGlobalConfigBackupIfNeeded(
  cutoffDate: Date,
): Promise<void> {
  const file = getGlobalClaudeFile()
  const fs = getFsImplementation()
  const fileBase = basename(file)
  const backupDir = getConfigBackupDir()

  try {
    let entries: string[] = []
    try {
      entries = fs.readdirStringSync(backupDir)
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        entries = []
      } else {
        throw err
      }
    }

    const freshBackups: string[] = []
    for (const name of entries) {
      if (
        !name.startsWith(`${fileBase}.backup.`) ||
        !/^\d+$/.test(name.slice(`${fileBase}.backup.`.length))
      ) {
        continue
      }
      const fullPath = join(backupDir, name)
      try {
        const stat = fs.statSync(fullPath)
        if (stat.isFile() && stat.mtime >= cutoffDate) {
          freshBackups.push(fullPath)
        }
      } catch {
        // Ignore stat failures
      }
    }

    if (
      selectBestBackupCandidate(
        freshBackups.sort(),
        readBackupCandidateSync,
        true,
      ) !== null
    ) {
      return
    }

    const content = fs.readFileSync(file, { encoding: 'utf-8' })
    if (Buffer.byteLength(content) >= MAX_BACKUP_INSPECT_BYTES) {
      return
    }
    if (selectBestBackupCandidate([file], () => content, true) === null) {
      return
    }

    const stamp = Math.floor(Date.now() / 60_000) * 60_000
    fs.mkdirSync(backupDir)
    writeFileSyncAndFlush_DEPRECATED(
      join(backupDir, `${fileBase}.backup.${stamp}`),
      content,
      { encoding: 'utf-8', mode: 0o600 },
    )
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') {
      logForDebugging(`Failed to renew config backup: ${err}`, {
        level: 'error',
      })
    }
  }
}

/**
 * Official 2.1.319 `z_()` / `d$a()` (#1738): detect when both a legacy
 * `<configDir>/.config.json` and the primary `.claude.json` exist as distinct
 * non-empty regular files so the active legacy file doesn't silently shadow
 * the primary config.
 */
export function detectTwoConfigFiles(opts?: {
  legacyPath?: string
  primaryPath?: string
}): { active: string; unused: string } | null {
  const fs = getFsImplementation()
  const legacyPath =
    opts?.legacyPath ?? join(getClaudeConfigHomeDir(), '.config.json')
  const primaryPath =
    opts?.primaryPath ??
    join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json')
  if (legacyPath === primaryPath) return null
  try {
    const legacyStats = fs.statSync(legacyPath)
    if (!legacyStats.isFile() || legacyStats.size <= 0) return null
    const primaryStats = fs.statSync(primaryPath)
    if (!primaryStats.isFile() || primaryStats.size <= 0) return null
    if (
      process.platform !== 'win32' &&
      primaryStats.dev === legacyStats.dev &&
      primaryStats.ino === legacyStats.ino
    ) {
      return null
    }
    return { active: legacyPath, unused: primaryPath }
  } catch {
    return null
  }
}

/**
 * Official 2.1.319 `B()` (#1738): build the `config-two-files` stderr warning
 * text naming which config file is active and which is unused.
 */
export function formatTwoConfigFilesWarning(
  active: string,
  unused: string,
  version?: string,
): string {
  const hint =
    process.platform === 'win32'
      ? 'The one with hasCompletedOnboarding or mcpServers in it is usually yours.'
      : `The file with the higher count here is usually yours, and this prints nothing else from them: grep -c -E '"(hasCompletedOnboarding|mcpServers)"' "${active}" "${unused}".`
  const ver = version ? `version ${version}` : 'this version'
  return `Two Claude Code config files exist: this run uses ${active}, not ${unused}. ${hint} To end this: if several hosts share this home, first get every host to ${ver} or later, since an older one can write a moved .config.json back. Then stop your Claude processes on every host, move aside the one you do not want, and start none until no host lists it.`
}

/**
 * Official 2.1.319 `B()` (#1738): warn on stderr (key: `config-two-files`)
 * when a home directory holds both legacy and primary config files.
 */
export function warnIfTwoConfigFilesExist(opts?: {
  legacyPath?: string
  primaryPath?: string
  writeStderr?: (text: string) => void
  version?: string
}): string | null {
  if (process.env.CLAUDE_CODE_SESSION_KIND === 'bg') return null
  const found = detectTwoConfigFiles(opts)
  if (!found) return null
  const msg = formatTwoConfigFilesWarning(
    found.active,
    found.unused,
    opts?.version,
  )
  logForDebugging(msg, { level: 'warn' })
  const write =
    opts?.writeStderr ?? ((text: string) => process.stderr.write(text))
  try {
    write(`\n${msg}\n`)
  } catch {
    // best-effort stderr write
  }
  return msg
}

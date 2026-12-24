/**
 * Official 2.1.347 (#588): Hardening for files that Claude saves from
 * connectors (MCP) and the web (WebFetch) when signed in to Claude:
 * - On macOS and Linux: restrict file permissions to owner-read/write only
 *   (`0o600`) so other local users cannot read saved external content.
 * - On macOS: attach the `com.apple.quarantine` extended attribute via
 *   `/usr/bin/xattr` (`0081;<hexTimestamp>;Claude Code;`).
 * - On Windows: write the Mark-of-the-Web Alternate Data Stream
 *   `(<path>:Zone.Identifier)` with `[ZoneTransfer]\nZoneId=3\n`.
 */

import { execFile } from 'child_process'
import { chmod, writeFile } from 'fs/promises'
import { promisify } from 'util'
import { logForDebugging } from './debug.js'

const execFileAsync = promisify(execFile)

export const DOWNLOADED_FILE_MODE = 0o600
export const MACOS_QUARANTINE_XATTR = 'com.apple.quarantine'
export const MACOS_XATTR_BIN = '/usr/bin/xattr'
export const WINDOWS_ZONE_IDENTIFIER_SUFFIX = ':Zone.Identifier'
export const WINDOWS_ZONE_TRANSFER_CONTENT = '[ZoneTransfer]\nZoneId=3\n'

/**
 * Format the macOS `com.apple.quarantine` xattr value matching official 2.1.347:
 * `0081;<hex-unix-seconds>;Claude Code;`
 */
export function formatMacOsQuarantineValue(nowMs: number = Date.now()): string {
  const hexSec = Math.floor(nowMs / 1000).toString(16)
  return `0081;${hexSec};Claude Code;`
}

export type HardenDownloadedFileResult = {
  chmodApplied: boolean
  markApplied: 'macos_quarantine' | 'windows_zone_identifier' | 'none'
}

export type HardenDownloadedFileDeps = {
  platform?: NodeJS.Platform
  isSignedInToClaude?: boolean
  nowMs?: number
  chmodFn?: (path: string, mode: number) => Promise<void>
  writeFileFn?: (path: string, data: string, encoding: 'utf8') => Promise<void>
  execFileFn?: (
    file: string,
    args: readonly string[],
  ) => Promise<{ stdout: string; stderr: string }>
}

function defaultIsSignedInToClaude(): boolean {
  try {
    // Lazy require avoids any startup cycle with auth modules.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { isAnthropicAuthEnabled } =
      require('./auth/accountStatus.js') as typeof import('./auth/accountStatus.js')
    return isAnthropicAuthEnabled()
  } catch {
    return false
  }
}

/**
 * Apply owner-only permissions (`0o600` on macOS/Linux) and platform download
 * provenance marks (`com.apple.quarantine` on macOS, `Zone.Identifier` ADS on
 * Windows) to a file saved from connectors or the web when signed in to Claude.
 * Best-effort: failures are logged for debugging and never break the save.
 */
export async function hardenDownloadedFile(
  filepath: string,
  deps?: HardenDownloadedFileDeps,
): Promise<HardenDownloadedFileResult> {
  const signedIn = deps?.isSignedInToClaude ?? defaultIsSignedInToClaude()
  if (!signedIn) {
    return { chmodApplied: false, markApplied: 'none' }
  }

  const platform = deps?.platform ?? process.platform
  let chmodApplied = false
  let markApplied: HardenDownloadedFileResult['markApplied'] = 'none'

  if (platform === 'darwin' || platform === 'linux') {
    const chmodImpl = deps?.chmodFn ?? ((p, m) => chmod(p, m))
    try {
      await chmodImpl(filepath, DOWNLOADED_FILE_MODE)
      chmodApplied = true
    } catch (err) {
      logForDebugging(
        `[downloadedFileSecurity] chmod 0600 failed for ${filepath}: ${err instanceof Error ? err.message : String(err)}`,
        { level: 'warn' },
      )
    }
  }

  if (platform === 'darwin') {
    const execImpl =
      deps?.execFileFn ??
      ((file, args) =>
        execFileAsync(file, [...args], { timeout: 3000, windowsHide: true }))
    try {
      const value = formatMacOsQuarantineValue(deps?.nowMs)
      await execImpl(MACOS_XATTR_BIN, [
        '-w',
        MACOS_QUARANTINE_XATTR,
        value,
        filepath,
      ])
      markApplied = 'macos_quarantine'
    } catch (err) {
      logForDebugging(
        `[downloadedFileSecurity] xattr ${MACOS_QUARANTINE_XATTR} failed for ${filepath}: ${err instanceof Error ? err.message : String(err)}`,
        { level: 'warn' },
      )
    }
  } else if (platform === 'win32') {
    const writeImpl =
      deps?.writeFileFn ?? ((p, data, enc) => writeFile(p, data, enc))
    try {
      await writeImpl(
        `${filepath}${WINDOWS_ZONE_IDENTIFIER_SUFFIX}`,
        WINDOWS_ZONE_TRANSFER_CONTENT,
        'utf8',
      )
      markApplied = 'windows_zone_identifier'
    } catch (err) {
      logForDebugging(
        `[downloadedFileSecurity] Zone.Identifier ADS write failed for ${filepath}: ${err instanceof Error ? err.message : String(err)}`,
        { level: 'warn' },
      )
    }
  }

  return { chmodApplied, markApplied }
}

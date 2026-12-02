/**
 * File-based debug logger for Remote Control bridge diagnostics.
 * Writes [RC-DEBUG] lines to ~/.claude/rc-debug.log so they survive
 * Ink's stdout capture in the REPL / bridge UI.
 */
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getBootstrapSessionHost, HostSlot } from '../utils/sessionHost.js'

const LOG_PATH = join(homedir(), '.claude', 'rc-debug.log')

function ensureLogDir() {
  const dir = join(homedir(), '.claude')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
}

function isSymlinkPath(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

function tightenLogPermissions(): void {
  if (process.platform === 'win32') return
  try {
    if (!isSymlinkPath(LOG_PATH)) {
      chmodSync(LOG_PATH, 0o600)
    }
  } catch {
    // best-effort
  }
}

const rcDebugLogHostSlot = new HostSlot<{ headerWritten: boolean }>(() => ({
  headerWritten: false,
}))

export function rcLog(msg: string): void {
  try {
    const hostState = rcDebugLogHostSlot.of(getBootstrapSessionHost())
    if (!hostState.headerWritten) {
      ensureLogDir()
      if (isSymlinkPath(LOG_PATH)) return
      appendFileSync(
        LOG_PATH,
        `\n===== RC-DEBUG session ${new Date().toISOString()} =====\n`,
        { mode: 0o600 },
      )
      tightenLogPermissions()
      hostState.headerWritten = true
    }
    if (isSymlinkPath(LOG_PATH)) return
    const ts = new Date().toISOString().slice(11, 23) // HH:mm:ss.SSS
    appendFileSync(LOG_PATH, `[${ts}] ${msg}\n`, { mode: 0o600 })
  } catch {
    // best-effort — never crash the bridge
  }
}

/** Clear the log file at session start. */
export function rcLogClear(): void {
  try {
    ensureLogDir()
    if (isSymlinkPath(LOG_PATH)) return
    appendFileSync(LOG_PATH, '', { mode: 0o600 })
    tightenLogPermissions()
  } catch {}
}

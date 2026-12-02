/**
 * File-based debug logger for Remote Control bridge diagnostics.
 * Writes [RC-DEBUG] lines to ~/.claude/rc-debug.log so they survive
 * Ink's stdout capture in the REPL / bridge UI.
 */
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { getBootstrapSessionHost, HostSlot } from '../utils/sessionHost.js'
import { redactSecrets } from './debugUtils.js'

const LOG_PATH = join(homedir(), '.claude', 'rc-debug.log')

function ensureLogDir(logPath: string) {
  const dir = dirname(logPath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
}

function appendSafeLogLine(logPath: string, content: string): void {
  ensureLogDir(logPath)
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_APPEND |
    (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0))
  const fd = openSync(logPath, flags, 0o600)
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return
    if (process.platform !== 'win32') {
      try {
        fchmodSync(fd, 0o600)
      } catch {
        // best-effort
      }
    }
    if (content.length > 0) {
      writeSync(fd, content, undefined, 'utf8')
    }
  } finally {
    closeSync(fd)
  }
}

const rcDebugLogHostSlot = new HostSlot<{ headerWritten: boolean }>(() => ({
  headerWritten: false,
}))

export function rcLog(msg: string, logPath: string = LOG_PATH): void {
  try {
    const hostState = rcDebugLogHostSlot.of(getBootstrapSessionHost())
    const sanitized = redactSecrets(msg)
    if (!hostState.headerWritten) {
      appendSafeLogLine(
        logPath,
        `\n===== RC-DEBUG session ${new Date().toISOString()} =====\n`,
      )
      hostState.headerWritten = true
    }
    const ts = new Date().toISOString().slice(11, 23) // HH:mm:ss.SSS
    appendSafeLogLine(logPath, `[${ts}] ${sanitized}\n`)
  } catch {
    // best-effort — never crash the bridge
  }
}

/** Clear the log file at session start. */
export function rcLogClear(logPath: string = LOG_PATH): void {
  try {
    appendSafeLogLine(logPath, '')
  } catch {}
}

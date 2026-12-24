/**
 * Official 2.1.354 (#86):
 * 1. Linux concurrent-session isolation: unique per-PID + per-session socket
 *    and temp paths so multiple Claude Code sessions starting concurrently
 *    never collide on `/tmp/claude-http-*.sock` or shared temp directories.
 * 2. macOS orphan child cleanup: track active sandboxed child process groups
 *    for orderly teardown on exit AND provide a lightweight POSIX parent-death
 *    guard wrapper so sandboxed commands stop promptly even if Claude Code is
 *    killed (`SIGKILL`) or crashes on macOS (which lacks Linux PR_SET_PDEATHSIG).
 */

import { randomBytes } from 'crypto'
import { tmpdir } from 'os'
import { join } from 'path'
import { getSessionId } from '../../../bootstrap/state.js'
import { registerCleanup } from '../../cleanupRegistry.js'
import { getBootstrapSessionHost, HostSlot } from '../../sessionHost.js'

export type UniqueLinuxSandboxPaths = {
  httpSocketPath: string
  socksSocketPath: string
  tmpDir: string
  token: string
}

function sanitizeTokenSegment(raw: string, maxLen: number): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, maxLen)
}

/**
 * Build collision-free Linux sandbox Unix-domain socket paths and temp
 * directory scoped to PID + session ID + cryptographic nonce.
 * Keeps paths well under the Linux 108-byte `sun_path` limit.
 */
export function buildUniqueLinuxSandboxSocketPaths(opts?: {
  tmpDir?: string
  pid?: number
  sessionId?: string
  nonce?: string
}): UniqueLinuxSandboxPaths {
  const baseTmp = opts?.tmpDir ?? tmpdir()
  const pid = opts?.pid ?? process.pid
  const rawSession = opts?.sessionId ?? getSessionId() ?? ''
  const shortSession = sanitizeTokenSegment(rawSession, 8) || 's'
  const nonce =
    opts?.nonce !== undefined
      ? sanitizeTokenSegment(opts.nonce, 12)
      : randomBytes(6).toString('hex')
  const token = `${pid}-${shortSession}-${nonce}`
  return {
    httpSocketPath: join(baseTmp, `claude-http-${token}.sock`),
    socksSocketPath: join(baseTmp, `claude-socks-${token}.sock`),
    tmpDir: join(baseTmp, `claude-sbx-${token}`),
    token,
  }
}

/**
 * Wrap a macOS sandboxed shell command with a lightweight parent-liveness
 * death guard: if `parentPid` exits (including `SIGKILL` or crash), the
 * watchdog terminates the child command cleanly so sandboxed processes do not
 * continue running orphaned on macOS.
 *
 * When the command finishes normally, the watchdog is terminated immediately
 * so it adds zero shutdown latency and leaves no background processes behind.
 */
export function wrapMacOsSandboxedCommandWithDeathGuard(
  command: string,
  parentPid: number = process.pid,
): string {
  if (!Number.isInteger(parentPid) || parentPid <= 1) {
    return command
  }
  if (command.includes('__cc_parent_pid=')) {
    return command
  }
  // Run the command in a subshell while a background loop checks `kill -0` on
  // Claude Code's PID. If Claude Code dies, kill the child and exit; when the
  // child exits normally, kill the watchdog and preserve the child exit code.
  return [
    `__cc_parent_pid=${parentPid};`,
    `{ ${command}\n} & __cc_child_pid=$!;`,
    `( while kill -0 "$__cc_parent_pid" 2>/dev/null; do sleep 1; done; kill -TERM "$__cc_child_pid" 2>/dev/null || true; sleep 0.2; kill -KILL "$__cc_child_pid" 2>/dev/null || true ) >/dev/null 2>&1 & __cc_wd_pid=$!;`,
    `wait "$__cc_child_pid"; __cc_rc=$?;`,
    `kill "$__cc_wd_pid" 2>/dev/null || true;`,
    `wait "$__cc_wd_pid" 2>/dev/null || true;`,
    `exit "$__cc_rc"`,
  ].join(' ')
}

type ActiveSandboxedChildrenState = {
  pgids: Set<number>
  cleanupRegistered: boolean
}

const activeSandboxedChildrenSlot = new HostSlot<ActiveSandboxedChildrenState>(
  () => ({
    pgids: new Set<number>(),
    cleanupRegistered: false,
  }),
)

/**
 * Register an active sandboxed child PID / process-group ID so it is killed
 * if Claude Code exits (especially on macOS where `detached: true` creates a
 * separate process group).
 */
export function registerSandboxedChildPgid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1) return
  const state = activeSandboxedChildrenSlot.of(getBootstrapSessionHost())
  state.pgids.add(pid)
  if (!state.cleanupRegistered) {
    state.cleanupRegistered = true
    registerCleanup(() => {
      killActiveSandboxedChildren()
    })
  }
}

export function unregisterSandboxedChildPgid(pid: number): void {
  const state = activeSandboxedChildrenSlot.peek(getBootstrapSessionHost())
  state?.pgids.delete(pid)
}

/**
 * Terminate all tracked sandboxed child process groups (best-effort SIGTERM
 * followed by fallback direct-PID kill). Accepts an injectable `killFn` for
 * deterministic unit testing.
 */
export function killActiveSandboxedChildren(
  killFn: (pid: number, signal?: NodeJS.Signals | number) => void = (p, s) => {
    process.kill(p, s)
  },
): number[] {
  const state = activeSandboxedChildrenSlot.peek(getBootstrapSessionHost())
  if (!state || state.pgids.size === 0) return []
  const killed: number[] = []
  for (const pid of [...state.pgids]) {
    state.pgids.delete(pid)
    try {
      // Negative PID targets the entire POSIX process group.
      killFn(-pid, 'SIGTERM')
      killed.push(pid)
    } catch {
      try {
        killFn(pid, 'SIGTERM')
        killed.push(pid)
      } catch {
        // Already exited
      }
    }
  }
  return killed
}

export function getActiveSandboxedChildPgidsForTesting(): number[] {
  const state = activeSandboxedChildrenSlot.peek(getBootstrapSessionHost())
  return state ? [...state.pgids] : []
}

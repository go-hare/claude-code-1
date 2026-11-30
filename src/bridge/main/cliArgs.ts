import { feature } from 'bun:bundle'
import { resolve } from 'path'
import type { SpawnMode } from '../types.js'
import {
  isMultiSessionSpawnEnabled,
  type ParsedArgs,
  SPAWN_SESSIONS_DEFAULT,
} from './types.js'

/**
 * #1785 / #1786 / #1906 / #1930 — Custom input reader for `claude remote-control`
 * first-run questions:
 * - On non-TTY (piped input, e.g. `printf y | claude remote-control`), EOF
 *   without a trailing newline counts as the typed answer (#1786).
 * - On TTY, EOF without Enter (Ctrl+D after typing `y`) or Ctrl+C resolves
 *   `undefined` so unanswered prompts do not silently accept (#1906, #1785).
 * - Empty EOF (scripts/services/batch jobs) resolves `undefined` (#1785).
 */
export async function askRemoteControlQuestion(
  question: string,
  opts?: {
    input?: NodeJS.ReadableStream & { isTTY?: boolean }
    output?: NodeJS.WritableStream
    isTTY?: boolean
  },
): Promise<string | undefined> {
  const rawInput = opts?.input ?? process.stdin
  const input: NodeJS.ReadableStream = rawInput
  const output: NodeJS.WritableStream = opts?.output ?? process.stdout
  const isTTY = opts?.isTTY ?? Boolean((rawInput as { isTTY?: boolean }).isTTY)

  output.write(question)

  return new Promise<string | undefined>(resolve => {
    let settled = false
    let buffer = ''

    const cleanup = () => {
      input.removeListener('data', onData)
      input.removeListener('end', onEnd)
      input.removeListener('close', onClose)
      input.removeListener('error', onError)
      if (input === process.stdin) {
        process.removeListener('SIGINT', onSigint)
      }
      if (typeof (input as { pause?: () => void }).pause === 'function') {
        ;(input as { pause: () => void }).pause()
      }
    }

    const finish = (value: string | undefined) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }

    const onData = (chunk: string | Buffer) => {
      const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (str.includes('\x03')) {
        finish(undefined)
        return
      }
      buffer += str
      const nlIdx = buffer.search(/[\r\n]/)
      if (nlIdx !== -1) {
        finish(buffer.slice(0, nlIdx))
      }
    }

    const onEnd = () => {
      if (!isTTY && buffer.length > 0) {
        finish(buffer)
      } else {
        finish(undefined)
      }
    }

    const onClose = () => {
      if (!isTTY && buffer.length > 0) {
        finish(buffer)
      } else {
        finish(undefined)
      }
    }

    const onError = () => {
      finish(undefined)
    }

    const onSigint = () => {
      finish(undefined)
    }

    input.on('data', onData)
    input.once('end', onEnd)
    input.once('close', onClose)
    input.once('error', onError)
    if (input === process.stdin) {
      process.once('SIGINT', onSigint)
    }
    if (typeof (input as { resume?: () => void }).resume === 'function') {
      ;(input as { resume: () => void }).resume()
    }
  })
}

/**
 * #1785 / #1930 / official `fs(question, nextStep)` — actionable error message
 * when a `claude remote-control` first-run question gets no answer.
 */
export function formatUnansweredRemoteControlQuestion(
  question: string,
  nextStep: string,
): string {
  return `\nRemote Control did not start: "${question}" got no answer. ${nextStep}`
}

const SPAWN_FLAG_VALUES = ['session', 'same-dir', 'worktree'] as const

function parseSpawnValue(raw: string | undefined): SpawnMode | string {
  if (raw === 'session') return 'single-session'
  if (raw === 'same-dir') return 'same-dir'
  if (raw === 'worktree') return 'worktree'
  return `--spawn requires one of: ${SPAWN_FLAG_VALUES.join(', ')} (got: ${raw ?? '<missing>'})`
}

function parseCapacityValue(raw: string | undefined): number | string {
  const n = raw === undefined ? NaN : parseInt(raw, 10)
  if (isNaN(n) || n < 1) {
    return `--capacity requires a positive integer (got: ${raw ?? '<missing>'})`
  }
  return n
}

export function parseArgs(args: string[]): ParsedArgs {
  let verbose = false
  const sandbox = false
  let debugFile: string | undefined
  let sessionTimeoutMs: number | undefined
  let permissionMode: string | undefined
  let chrome: boolean | undefined
  let name: string | undefined
  let help = false
  let spawnMode: SpawnMode | undefined
  let capacity: number | undefined
  let createSessionInDir: boolean | undefined
  let sessionId: string | undefined
  let settings: string | undefined
  let continueSession = false

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--verbose' || arg === '-v') {
      verbose = true
    } else if (arg === '--sandbox' || arg === '--no-sandbox') {
      return makeError(
        `${arg} is not supported by claude remote-control. The flag had no effect and was removed. ${arg === '--sandbox' ? 'To sandbox sessions, set sandbox.enabled to true in settings.' : 'Remove it from the command.'}`,
      )
    } else if (arg === '--debug-file' && i + 1 < args.length) {
      debugFile = resolve(args[++i]!)
    } else if (arg.startsWith('--debug-file=')) {
      debugFile = resolve(arg.slice('--debug-file='.length))
    } else if (arg === '--session-timeout' && i + 1 < args.length) {
      sessionTimeoutMs = parseInt(args[++i]!, 10) * 1000
    } else if (arg.startsWith('--session-timeout=')) {
      sessionTimeoutMs =
        parseInt(arg.slice('--session-timeout='.length), 10) * 1000
    } else if (arg === '--permission-mode' && i + 1 < args.length) {
      permissionMode = args[++i]!
    } else if (arg.startsWith('--permission-mode=')) {
      permissionMode = arg.slice('--permission-mode='.length)
    } else if (arg === '--chrome') {
      chrome = true
    } else if (arg === '--no-chrome') {
      chrome = false
    } else if (arg === '--name' && i + 1 < args.length) {
      name = args[++i]!
    } else if (arg.startsWith('--name=')) {
      name = arg.slice('--name='.length)
    } else if (
      feature('KAIROS') &&
      arg === '--session-id' &&
      i + 1 < args.length
    ) {
      sessionId = args[++i]!
      if (!sessionId) {
        return makeError('--session-id requires a value')
      }
    } else if (feature('KAIROS') && arg.startsWith('--session-id=')) {
      sessionId = arg.slice('--session-id='.length)
      if (!sessionId) {
        return makeError('--session-id requires a value')
      }
    } else if (feature('KAIROS') && (arg === '--continue' || arg === '-c')) {
      continueSession = true
    } else if (arg === '--spawn' || arg.startsWith('--spawn=')) {
      if (spawnMode !== undefined) {
        return makeError('--spawn may only be specified once')
      }
      const raw = arg.startsWith('--spawn=')
        ? arg.slice('--spawn='.length)
        : args[++i]
      const v = parseSpawnValue(raw)
      if (v === 'single-session' || v === 'same-dir' || v === 'worktree') {
        spawnMode = v
      } else {
        return makeError(v)
      }
    } else if (arg === '--capacity' || arg.startsWith('--capacity=')) {
      if (capacity !== undefined) {
        return makeError('--capacity may only be specified once')
      }
      const raw = arg.startsWith('--capacity=')
        ? arg.slice('--capacity='.length)
        : args[++i]
      const v = parseCapacityValue(raw)
      if (typeof v === 'number') capacity = v
      else return makeError(v)
    } else if (arg === '--create-session-in-dir') {
      createSessionInDir = true
    } else if (arg === '--no-create-session-in-dir') {
      createSessionInDir = false
    } else if (arg === '--settings' || arg.startsWith('--settings=')) {
      const raw = arg.startsWith('--settings=')
        ? arg.slice('--settings='.length)
        : args[++i]
      if (!raw) {
        return makeError('--settings requires a file path')
      }
      settings = raw
    } else {
      return makeError(
        `Unknown argument: ${arg}\nRun 'claude remote-control --help' for usage.`,
      )
    }
  }

  // Note: gate check for --spawn/--capacity/--create-session-in-dir is in bridgeMain
  // (gate-aware error). Flag cross-validation happens here.

  // --capacity only makes sense for multi-session modes.
  if (spawnMode === 'single-session' && capacity !== undefined) {
    return makeError(
      `--capacity cannot be used with --spawn=session (single-session mode has fixed capacity 1).`,
    )
  }

  // --session-id / --continue resume a specific session on its original
  // environment; incompatible with spawn-related flags (which configure
  // fresh session creation), and mutually exclusive with each other.
  if (
    (sessionId || continueSession) &&
    (spawnMode !== undefined ||
      capacity !== undefined ||
      createSessionInDir !== undefined)
  ) {
    return makeError(
      `--session-id and --continue cannot be used with --spawn, --capacity, or --create-session-in-dir.`,
    )
  }
  if (sessionId && continueSession) {
    return makeError(`--session-id and --continue cannot be used together.`)
  }

  return {
    verbose,
    sandbox,
    debugFile,
    sessionTimeoutMs,
    permissionMode,
    chrome,
    name,
    spawnMode,
    capacity,
    createSessionInDir,
    sessionId,
    settings,
    continueSession,
    help,
  }

  function makeError(error: string): ParsedArgs {
    return {
      verbose,
      sandbox,
      debugFile,
      sessionTimeoutMs,
      permissionMode,
      chrome,
      name,
      spawnMode,
      capacity,
      createSessionInDir,
      sessionId,
      settings,
      continueSession,
      help,
      error,
    }
  }
}

export async function printHelp(): Promise<void> {
  // Use EXTERNAL_PERMISSION_MODES for help text — internal modes (bubble)
  // are ant-only and auto is feature-gated; they're still accepted by validation.
  const { EXTERNAL_PERMISSION_MODES } = await import(
    '../../types/permissions.js'
  )
  const modes = EXTERNAL_PERMISSION_MODES.join(', ')
  const showServer = await isMultiSessionSpawnEnabled()
  const serverOptions = showServer
    ? `  --spawn <mode>                   Spawn mode: same-dir, worktree, session
                                   (default: same-dir)
  --capacity <N>                   Max concurrent sessions in worktree or
                                   same-dir mode (default: ${SPAWN_SESSIONS_DEFAULT})
  --[no-]create-session-in-dir     Pre-create a session in the current
                                   directory; in worktree mode this session
                                   stays in cwd while on-demand sessions get
                                   isolated worktrees (default: on)
`
    : ''
  const serverDescription = showServer
    ? `
  Remote Control runs as a persistent server that accepts multiple concurrent
  sessions in the current directory. One session is pre-created on start so
  you have somewhere to type immediately. Use --spawn=worktree to isolate
  each on-demand session in its own git worktree, or --spawn=session for
  the classic single-session mode (exits when that session ends). Press 'w'
  during runtime to toggle between same-dir and worktree.
`
    : ''
  const serverNote = showServer
    ? `  - Worktree mode requires a git repository or WorktreeCreate/WorktreeRemove hooks
`
    : ''
  const help = `
Remote Control - Connect your local environment to claude.ai/code

USAGE
  claude remote-control [options]
OPTIONS
  --name <name>                    Name for the session (shown in claude.ai/code)
${
  feature('KAIROS')
    ? `  -c, --continue                   Resume the last session in this directory
  --session-id <id>                Resume a specific session by ID (cannot be
                                   used with spawn flags or --continue)
`
    : ''
}  --permission-mode <mode>         Permission mode for spawned sessions
                                   (${modes})
  --settings <file>                Settings file to apply to every session started
  --[no-]chrome                    Claude in Chrome for spawned sessions
                                   (default: off; a session started from a
                                   project follows this machine's /chrome
                                   setting)
  --debug-file <path>              Write debug logs to file
  -v, --verbose                    Enable verbose output
  -h, --help                       Show this help
${serverOptions}
DESCRIPTION
  Remote Control allows you to control sessions on your local device from
  claude.ai/code (https://claude.ai/code). Run this command in the
  directory you want to work in, then connect from the Claude app or web.
${serverDescription}
NOTES
  - You must be logged in with a Claude account that has a subscription
  - Run \`claude\` first in the directory to accept the workspace trust dialog
${serverNote}`
  console.log(help)
}

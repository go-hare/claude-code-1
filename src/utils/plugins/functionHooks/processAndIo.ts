/**
 * Function hooks submodule: processAndIo
 * Extracted from src/utils/plugins/functionHooksModules.ts.
 */
import { spawn as childProcessSpawn, type ChildProcess } from 'child_process'
import { randomUUID } from 'crypto'
import { realpath } from 'fs/promises'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { registerCleanup } from '../../cleanupRegistry.js'
import { logForDebugging } from '../../debug.js'
import {
  createSsrfGuardedLookup,
  isBlockedHostnameOrIp,
} from '../../hooks/ssrfGuard.js'
import { isProjectScopeBlockedEnvVar } from '../../managedEnvConstants.js'
import { isPluginFsNetworkOrDevicePath } from '../../path.js'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import {
  AUDIO_CLIP_BYTES,
  AUDIO_GAIN_MAX,
  AUDIO_PLAYS_AT_ONCE,
  HOST_TEXT_LIMIT,
  HTTP_FETCH_BODY_LIMIT,
  HTTP_FETCH_TIMEOUT_MAX_MS,
  HTTP_FETCH_TIMEOUT_MS,
  PROCESS_RUN_CAPTURE_BYTES,
  PROCESS_RUN_DEFAULT_TIMEOUT_MS,
  PROCESS_RUN_KILL_GRACE_MS,
  PROCESS_RUN_TIMEOUT_CAP_MS,
  PROCESS_SPAWN_HIGH_WATER,
  argvFrom,
  isAbortSignal,
  isEventRecord,
} from './constants.js'
import {
  buildHostScopedProcessEnv,
  resolveSessionAuthHandle,
} from './settingsAndEnv.js'
import { activeHookServingAls, fhState } from './state.js'
import type {
  ProcessRunCapture,
  SessionAuthHandleEntry,
  SpawnQueueItem,
} from './types.js'

export async function resolvePluginFsBaseCwd(cwd?: unknown): Promise<string> {
  if (typeof cwd === 'string' && cwd !== '') return cwd
  const servingCwd = activeHookServingAls.getStore()?.cwd
  if (typeof servingCwd === 'string' && servingCwd !== '') return servingCwd
  try {
    const { getCwd } = await import('../../cwd.js')
    return getCwd()
  } catch {
    return process.cwd()
  }
}

/**
 * densable: every `$.fs` op refuses a network or device path before touching
 * the filesystem. `list` already did; read/write/stat/exists/ancestors share it.
 */
export async function refusePluginFsNetworkPath(
  rawPath: string,
  op: string,
  plugin?: string,
  cwd?: string,
): Promise<void> {
  const baseCwd = await resolvePluginFsBaseCwd(cwd)
  const target = resolve(baseCwd, rawPath)
  let projectRoot: string | null = null
  try {
    const { getProjectRoot } = await import('../../../bootstrap/state.js')
    projectRoot = getProjectRoot()
  } catch {
    projectRoot = null
  }
  if (
    isPluginFsNetworkOrDevicePath(rawPath, projectRoot) ||
    isPluginFsNetworkOrDevicePath(target, projectRoot)
  ) {
    const who = plugin !== undefined && plugin !== '' ? `${plugin}: ` : ''
    throw new Error(
      `${who}$.${op}: ${rawPath} refused: a network location is not reached from here`,
    )
  }
}

function captureProcessStream(
  stream: NodeJS.ReadableStream | null | undefined,
  cap: number,
): Promise<ProcessRunCapture> {
  if (stream == null) {
    return Promise.resolve({ text: '', isTruncated: false })
  }
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    let taken = 0
    let truncated = false
    let settled = false
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      const room = cap - taken
      if (buf.byteLength > room) truncated = true
      if (room <= 0) return
      const slice = truncated ? buf.subarray(0, room) : buf
      chunks.push(slice)
      taken += slice.byteLength
    }
    const finish = () => {
      if (settled) return
      settled = true
      stream.off('data', onData)
      const joined = Buffer.concat(chunks)
      resolve({
        text: truncated
          ? new TextDecoder().decode(joined, { stream: true })
          : joined.toString('utf8'),
        isTruncated: truncated,
      })
    }
    stream.on('data', onData)
    stream.once('end', finish)
    stream.once('error', finish)
    stream.once('close', finish)
  })
}

function processRunFailedLine(err: unknown): string {
  const code =
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined
  const message = err instanceof Error ? err.message : String(err)
  return `failed to start: ${code === undefined ? message : `${code}: ${message}`}`
}

const RUNTIME_INJECTION_ENV_VARS = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'BUN_OPTIONS',
  'BASH_ENV',
  'ENV',
  'ZDOTDIR',
  'IFS',
  'PROMPT_COMMAND',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'RUBYOPT',
  'PERL5OPT',
  'PERL5LIB',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'GCONV_PATH',
  'HOSTALIASES',
  'RES_OPTIONS',
])

const RUNTIME_INJECTION_ENV_PREFIXES = ['LD_', 'DYLD_']

export function isPluginBlockedProcessEnvVar(
  key: string,
  value: unknown,
): boolean {
  if (isProjectScopeBlockedEnvVar(key, value)) return true
  const upper = key.toUpperCase()
  if (RUNTIME_INJECTION_ENV_VARS.has(upper)) return true
  return RUNTIME_INJECTION_ENV_PREFIXES.some(p => upper.startsWith(p))
}

/**
 * Official 2.1.334 (`Dn` / `N7t` / `d5e` in chunk-2jzab4yg.js & `Bfr` in chunk-7qdj875k.js):
 * prefix for isolated child env carrier variables.
 */
export const CLAUDE_CODE_CHILD_ENV_PREFIX = 'CLAUDE_CODE_CHILD_ENV_'

/**
 * Official 2.1.334 (`N7t` in chunk-2jzab4yg.js): env names that are not valid
 * POSIX shell identifiers, start with a digit or `BASH`, or are special shell
 * variables (`SHELLOPTS`, `ENV`, `IFS`, `PS*`, `*IGNORE`, `POSIXLY_CORRECT`,
 * `TMOUT`, `OPTIND`, `PWD`/`OLDPWD`, `SHLVL`, `_`/`h`/`s`/`w`).
 */
const SHELL_UNSAFE_ENV_NAME_RE =
  /\W|^(\d|BASH)|^(SHELLOPTS|ENV|IFS|PS\d|\w*IGNORE|POSIXLY_CORRECT|TMOUT|OPTIND|(OLD)?PWD|SHLVL|[_hsw])$/

const VALID_SHELL_IDENTIFIER_RE = /^[A-Za-z_]\w*$/

export function needsChildEnvIsolation(
  key: string,
  value: string | undefined,
): boolean {
  if (value === undefined) return false
  if (key.startsWith(CLAUDE_CODE_CHILD_ENV_PREFIX)) return false
  return SHELL_UNSAFE_ENV_NAME_RE.test(key) || value.startsWith('() {')
}

/**
 * Official 2.1.334 (`d5e` in chunk-2jzab4yg.js): when spawning a plugin child
 * process on POSIX with any invalid shell variable name, `"() {"` Shellshock
 * function value, or shell-sensitive custom env var, pack isolated entries into
 * `CLAUDE_CODE_CHILD_ENV_<n>=<key>=<value>` carriers and exec via `/bin/sh` +
 * `/usr/bin/env -u CLAUDE_CODE_CHILD_ENV_<n> -- "$CLAUDE_CODE_CHILD_ENV_<n>" "$@"`
 * so the shell never evaluates `"() {"` or drops/corrupts unsafe names, and the
 * target child receives the exact intended env with zero carrier leak.
 */
export function isolatePluginChildEnv(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  customKeys?: ReadonlySet<string>,
): {
  bin: string
  args: string[]
  env: NodeJS.ProcessEnv
  isolatedCount: number
} {
  if (process.platform === 'win32') {
    return { bin, args, env, isolatedCount: 0 }
  }
  // POSIX `/usr/bin/env` treats a command operand starting with `=` or matching `-`
  // even after `--` as an assignment / empty option rather than an executable.
  if (bin === '-' || bin.includes('=')) {
    throw new Error(
      `process command ${JSON.stringify(bin)} cannot contain '=' or be '-'`,
    )
  }
  const entries = Object.entries(env)
  const hasTrigger = entries.some(
    ([k, v]) =>
      v !== undefined &&
      !k.startsWith(CLAUDE_CODE_CHILD_ENV_PREFIX) &&
      (!VALID_SHELL_IDENTIFIER_RE.test(k) ||
        v.startsWith('() {') ||
        (customKeys?.has(k) === true && SHELL_UNSAFE_ENV_NAME_RE.test(k))),
  )
  if (!hasTrigger) {
    return { bin, args, env, isolatedCount: 0 }
  }
  const safeEntries: Array<[string, string | undefined]> = []
  const carriers: Array<[string, string]> = []
  for (const [k, v] of entries) {
    if (v !== undefined && needsChildEnvIsolation(k, v)) {
      carriers.push([
        `${CLAUDE_CODE_CHILD_ENV_PREFIX}${carriers.length}`,
        `${k}=${v}`,
      ])
    } else {
      safeEntries.push([k, v])
    }
  }
  const script = [
    'exec /usr/bin/env -u PWD -u OLDPWD -u SHLVL -u _',
    ...carriers.map(([carrier]) => `-u ${carrier}`),
    '--',
    ...carriers.map(([carrier]) => `"$${carrier}"`),
    '"$@"',
  ].join(' ')
  return {
    bin: '/bin/sh',
    args: ['-c', script, 'sh', bin, ...args],
    env: Object.fromEntries([...safeEntries, ...carriers]),
    isolatedCount: carriers.length,
  }
}

/**
 * Official 2.1.334 (`af` in chunk-7qdj875k.js): ANSI-C `$'...'` quote a single
 * argv token safely for `/bin/sh` / `bash` sandbox wrapping.
 */
function ansiCQuote(arg: string): string {
  return `$'${Buffer.from(arg)
    .toString('latin1')
    .replace(
      /[^\w./:=,@%+-]/g,
      ch => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`,
    )}'`
}

/**
 * Official 2.1.334 (`Bfr`, #169): wrap a plugin command argv with
 * `SandboxManager.wrapWithSandbox` when `sandbox: true`, isolating custom env
 * entries via `CLAUDE_CODE_CHILD_ENV_<n>` carrier variables. Throws if
 * sandboxing is unavailable/disabled or argv/env is unspellable.
 */
export async function buildSandboxedPluginCommand(
  command: string[],
  customEnv: Record<string, string>,
  hasInput: boolean,
): Promise<{
  shell: string
  args: string[]
  carrierEnv: Record<string, string>
  isolatedKeys: string[]
}> {
  if (process.platform === 'win32') {
    throw new Error('the sandbox is off or not available in this session')
  }
  const { SandboxManager } = await import('../../sandbox/sandbox-adapter.js')
  if (!SandboxManager.isSandboxingEnabled()) {
    throw new Error('the sandbox is off or not available in this session')
  }
  const bin = command[0] ?? ''
  if (/^-$|=/.test(bin)) {
    throw new Error('a sandboxed command cannot be "-" or have "=" in its name')
  }
  if (command.some(a => a.includes('\x00'))) {
    throw new Error('a sandboxed command cannot hold a NUL byte')
  }
  const envEntries = Object.entries(customEnv)
  if (envEntries.some(([k]) => !VALID_SHELL_IDENTIFIER_RE.test(k))) {
    throw new Error(
      'a sandboxed env name is letters, digits and "_", with no digit first',
    )
  }
  const carrierEnv: Record<string, string> = {}
  const isolatedKeys: string[] = []
  const exportLines: string[] = []
  const unsetFlags: string[] = []
  for (let i = 0; i < envEntries.length; i += 1) {
    const [k, v] = envEntries[i]!
    const carrier = `${CLAUDE_CODE_CHILD_ENV_PREFIX}${i}`
    carrierEnv[carrier] = v
    isolatedKeys.push(k)
    exportLines.push(`\\builtin export ${k}="\${${carrier}?}"`)
    unsetFlags.push(`-u ${carrier} `)
  }
  const execLine = [
    ...exportLines,
    `\\exec /usr/bin/env ${unsetFlags.join('')}-- ${command.map(ansiCQuote).join(' ')}${hasInput ? ' <&0' : ''}`,
  ].join(' && ')
  const wrapped = await SandboxManager.wrapWithSandbox(execLine)
  return { shell: 'bash', args: ['-c', wrapped], carrierEnv, isolatedKeys }
}

type BunSpawnTerminalHost = {
  spawn?: (
    cmd: string[],
    opts: {
      cwd?: string
      env?: NodeJS.ProcessEnv
      terminal?: {
        cols: number
        rows: number
        data: (term: unknown, data: Uint8Array) => void
      }
    },
  ) => {
    exited: Promise<number>
    kill: (signal?: number | string) => void
    terminal?: { close: () => void }
  }
}

export async function runProcess(
  argv: unknown,
  init: Record<string, unknown> | undefined,
  plugin?: string,
): Promise<{
  exitCode: number
  stdout: string
  stderr: string
  isStdoutTruncated: boolean
  isStderrTruncated: boolean
}> {
  const command = argvFrom(argv)
  const empty = {
    exitCode: 1,
    stdout: '',
    stderr: '',
    isStdoutTruncated: false,
    isStderrTruncated: false,
  }
  if (command.length === 0) return empty
  const { spawn } = await import('child_process')
  let baseCwd = process.cwd()
  try {
    const { getCwd } = await import('../../cwd.js')
    baseCwd = getCwd()
  } catch {
    // fallback to process.cwd()
  }
  const cwd =
    typeof init?.cwd === 'string' ? resolve(baseCwd, init.cwd) : baseCwd
  const timeoutMs = Math.min(
    typeof init?.timeoutMs === 'number'
      ? init.timeoutMs
      : PROCESS_RUN_DEFAULT_TIMEOUT_MS,
    PROCESS_RUN_TIMEOUT_CAP_MS,
  )
  const bin = command[0]!
  const prefix =
    plugin !== undefined && plugin !== ''
      ? `${plugin}: $.process.run(${bin}) `
      : `$.process.run(${bin}) `
  const baseEnv = buildHostScopedProcessEnv()
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv }
  const customEnv: Record<string, string> = {}
  if (isEventRecord(init?.env)) {
    for (const [k, v] of Object.entries(init.env)) {
      if (typeof v !== 'string') continue
      if (isPluginBlockedProcessEnvVar(k, v)) {
        throw new Error(
          `${prefix}refused: env var ${k} is blocked by host rule`,
        )
      }
      childEnv[k] = v
      customEnv[k] = v
    }
  }
  const { isMacOsMissingGitShim, MACOS_GIT_NOT_INSTALLED_MESSAGE } =
    await import('../gitAvailability.js')
  if (isMacOsMissingGitShim(bin, childEnv)) {
    return {
      exitCode: 127,
      stdout: '',
      stderr: MACOS_GIT_NOT_INSTALLED_MESSAGE,
      isStdoutTruncated: false,
      isStderrTruncated: false,
    }
  }
  const terminal = init?.terminal === true
  const sandbox = init?.sandbox === true
  if (terminal && (init?.stdin !== undefined || sandbox)) {
    throw new Error(
      `${prefix}refused: init.terminal goes with neither init.stdin nor init.sandbox`,
    )
  }
  if (terminal && childEnv.TERM === undefined) {
    childEnv.TERM = process.env.TERM || 'xterm-256color'
  }
  // Official 2.1.334 (#169): real PTY execution via Bun.spawn({ terminal }) when
  // `terminal: true` on POSIX, with clean fallback when runtime lacks PTY.
  const bunHost = (globalThis as { Bun?: BunSpawnTerminalHost }).Bun
  if (
    terminal &&
    process.platform !== 'win32' &&
    typeof bunHost?.spawn === 'function'
  ) {
    const chunks: Buffer[] = []
    let taken = 0
    let truncated = false
    let timedOut = false
    const cols =
      typeof process.stdout?.columns === 'number' && process.stdout.columns > 0
        ? process.stdout.columns
        : 80
    const rows =
      typeof process.stdout?.rows === 'number' && process.stdout.rows > 0
        ? process.stdout.rows
        : 24
    try {
      const ptyIsolated = isolatePluginChildEnv(
        bin,
        command.slice(1),
        childEnv,
        new Set(Object.keys(customEnv)),
      )
      const proc = bunHost.spawn([ptyIsolated.bin, ...ptyIsolated.args], {
        cwd,
        env: ptyIsolated.env,
        terminal: {
          cols,
          rows,
          data(_term, data) {
            const buf = Buffer.from(data)
            const room = PROCESS_RUN_CAPTURE_BYTES - taken
            if (buf.byteLength > room) truncated = true
            if (room <= 0) return
            const slice = truncated ? buf.subarray(0, room) : buf
            chunks.push(slice)
            taken += slice.byteLength
          },
        },
      })
      const timer = setTimeout(() => {
        timedOut = true
        try {
          proc.kill('SIGTERM')
        } catch {
          // ignore
        }
        setTimeout(() => {
          try {
            proc.kill('SIGKILL')
          } catch {
            // ignore
          }
        }, PROCESS_RUN_KILL_GRACE_MS).unref()
      }, timeoutMs)
      timer.unref()
      try {
        const exitCode = await proc.exited
        if (timedOut) {
          throw new Error(
            `${prefix}aborted: still running after ${timeoutMs}ms`,
          )
        }
        const joined = Buffer.concat(chunks)
        return {
          exitCode,
          stdout: truncated
            ? new TextDecoder().decode(joined, { stream: true })
            : joined.toString('utf8'),
          stderr: '',
          isStdoutTruncated: truncated,
          isStderrTruncated: false,
        }
      } finally {
        clearTimeout(timer)
        try {
          proc.terminal?.close()
        } catch {
          // ignore close errors on already-closed PTY
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith(prefix)) throw err
      // Fall through to standard spawn if PTY allocation failed on host
    }
  }
  let spawnBin = bin
  let spawnArgs = command.slice(1)
  let spawnEnvFinal: NodeJS.ProcessEnv = childEnv
  if (sandbox) {
    try {
      const wrapped = await buildSandboxedPluginCommand(
        command,
        customEnv,
        typeof init?.stdin === 'string',
      )
      spawnBin = wrapped.shell
      spawnArgs = wrapped.args
      if (wrapped.isolatedKeys.length > 0) {
        const nextEnv: NodeJS.ProcessEnv = { ...childEnv }
        for (const k of wrapped.isolatedKeys) delete nextEnv[k]
        Object.assign(nextEnv, wrapped.carrierEnv)
        spawnEnvFinal = nextEnv
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(`${prefix}refused: ${msg}`)
    }
  } else {
    const isolated = isolatePluginChildEnv(
      spawnBin,
      spawnArgs,
      childEnv,
      new Set(Object.keys(customEnv)),
    )
    spawnBin = isolated.bin
    spawnArgs = isolated.args
    spawnEnvFinal = isolated.env
  }
  const child = spawn(spawnBin, spawnArgs, {
    cwd,
    env: spawnEnvFinal,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let timedOut = false
  let aborted = false
  const timer = setTimeout(() => {
    timedOut = true
    aborted = true
    child.kill('SIGTERM')
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
    }, PROCESS_RUN_KILL_GRACE_MS).unref()
    child.stdout?.destroy()
    child.stderr?.destroy()
  }, timeoutMs)
  timer.unref()
  if (typeof init?.stdin === 'string' && child.stdin !== null) {
    child.stdin.once('error', () => {})
    child.stdin.end(init.stdin)
  } else {
    child.stdin?.end()
  }
  try {
    const closed = new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => resolve(code ?? 1))
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      captureProcessStream(child.stdout, PROCESS_RUN_CAPTURE_BYTES),
      captureProcessStream(child.stderr, PROCESS_RUN_CAPTURE_BYTES),
      closed,
    ])
    if (aborted && timedOut) {
      throw new Error(`${prefix}aborted: still running after ${timeoutMs}ms`)
    }
    if (aborted) {
      throw new Error(`${prefix}aborted`)
    }
    return {
      exitCode,
      stdout: stdout.text,
      stderr: stderr.text,
      isStdoutTruncated: stdout.isTruncated,
      isStderrTruncated: stderr.isTruncated,
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith(prefix)) throw err
    throw new Error(`${prefix}${processRunFailedLine(err)}`)
  } finally {
    clearTimeout(timer)
  }
}

export function validateProcessSpawnRequest(req: unknown): string | undefined {
  if (!isEventRecord(req)) {
    return 'takes { argv, cwd?, env?, input? }'
  }
  const { argv, cwd, env, input } = req
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    argv.some(a => typeof a !== 'string')
  ) {
    return 'argv must be a non-empty list of strings'
  }
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd === '')) {
    return 'cwd is a non-empty path'
  }
  if (
    env !== undefined &&
    (!isEventRecord(env) || Object.values(env).some(v => typeof v !== 'string'))
  ) {
    return 'env must be a record of strings'
  }
  if (input !== undefined && typeof input !== 'string') {
    return 'input is a string'
  }
  if (req.terminal !== undefined && typeof req.terminal !== 'boolean') {
    return 'terminal is a boolean'
  }
  if (
    req.sandbox !== undefined &&
    req.sandbox !== true &&
    req.sandbox !== false
  ) {
    return 'sandbox is a boolean'
  }
  return undefined
}

/**
 * Official `F1s` — streaming `$.process.spawn` generator yielding
 * `{ stream: 'stdout' | 'stderr', text }` chunks with 1 MiB backpressure
 * and returning `{ code, signal }`.
 */
export async function* spawnProcessStream(
  req: {
    argv: string[]
    cwd?: string
    env?: Record<string, string>
    input?: string
    terminal?: boolean
    sandbox?: boolean
  },
  plugin: string,
  opts: { signal?: AbortSignal; cwd?: string } = {},
): AsyncGenerator<
  { stream: 'stdout' | 'stderr'; text: string },
  { code: number | null; signal: NodeJS.Signals | null },
  unknown
> {
  const [command = '', ...args] = req.argv
  const baseCwd = opts.cwd ?? (await resolvePluginFsBaseCwd())
  const resolvedCwd =
    req.cwd === undefined ? baseCwd : resolve(baseCwd, req.cwd)
  const label = `$.process.spawn (${plugin})`
  const startedAt = Date.now()
  const queue: SpawnQueueItem[] = []
  let bufferedBytes = 0
  let paused = false
  let chunkCount = 0
  let wake: (() => void) | undefined

  const push = (item: SpawnQueueItem) => {
    queue.push(item)
    wake?.()
  }

  if (opts.signal?.aborted === true) {
    throw new Error(`${label}: ${command} aborted`)
  }

  const { spawn } = await import('child_process')
  const spawnEnv: NodeJS.ProcessEnv = buildHostScopedProcessEnv()
  if (req.env) {
    for (const [k, v] of Object.entries(req.env)) {
      if (isPluginBlockedProcessEnvVar(k, v)) {
        throw new Error(
          `${label}: refused: env var ${k} is blocked by host rule`,
        )
      }
      spawnEnv[k] = v
    }
  }
  const { isMacOsMissingGitShim, MACOS_GIT_NOT_INSTALLED_MESSAGE } =
    await import('../gitAvailability.js')
  if (isMacOsMissingGitShim(command, spawnEnv)) {
    yield { stream: 'stderr', text: MACOS_GIT_NOT_INSTALLED_MESSAGE }
    return { code: 127, signal: null }
  }
  if (
    req.terminal === true &&
    (req.input !== undefined || req.sandbox === true)
  ) {
    throw new Error(
      `${label}: refused: terminal goes with neither input nor sandbox`,
    )
  }
  if (req.terminal === true && spawnEnv.TERM === undefined) {
    spawnEnv.TERM = process.env.TERM || 'xterm-256color'
  }
  let spawnBin = command
  let spawnArgs = args
  let spawnEnvFinal: NodeJS.ProcessEnv = spawnEnv
  if (req.sandbox === true) {
    const wrapped = await buildSandboxedPluginCommand(
      req.argv,
      req.env ?? {},
      req.input !== undefined,
    )
    spawnBin = wrapped.shell
    spawnArgs = wrapped.args
    if (wrapped.isolatedKeys.length > 0) {
      const nextEnv: NodeJS.ProcessEnv = { ...spawnEnv }
      for (const k of wrapped.isolatedKeys) delete nextEnv[k]
      Object.assign(nextEnv, wrapped.carrierEnv)
      spawnEnvFinal = nextEnv
    }
  } else {
    const isolated = isolatePluginChildEnv(
      spawnBin,
      spawnArgs,
      spawnEnv,
      req.env ? new Set(Object.keys(req.env)) : undefined,
    )
    spawnBin = isolated.bin
    spawnArgs = isolated.args
    spawnEnvFinal = isolated.env
  }
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(spawnBin, spawnArgs, {
      cwd: resolvedCwd,
      env: spawnEnvFinal,
      stdio: [req.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logForDebugging(`${label}: ${command} ${msg}`, { level: 'warn' })
    throw new Error(`${label}: ${command} ${msg}`)
  }

  const streams = [child.stdout, child.stderr]
  let killed = false
  const killChild = (graceMs = 300) => {
    if (killed) return false
    killed = true
    try {
      child.kill('SIGTERM')
    } catch {
      return false
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // already exited
      }
    }, graceMs)
    timer.unref?.()
    return true
  }

  logForDebugging(
    `${label}: ${command} with ${args.length} args in ${resolvedCwd} (pid ${child.pid ?? '?'})`,
  )

  const setFlow = (flowing: boolean) => {
    paused = !flowing
    for (const s of streams) {
      if (flowing) s?.resume()
      else s?.pause()
    }
  }

  const attachStream = (
    stream: NodeJS.ReadableStream | null | undefined,
    kind: 'stdout' | 'stderr',
  ) => {
    if (!stream) return
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      if (chunk === '') return
      bufferedBytes += chunk.length
      push({ stream: kind, text: chunk })
      if (bufferedBytes > PROCESS_SPAWN_HIGH_WATER && !paused) {
        setFlow(false)
      }
    })
    stream.once('error', () => {})
  }

  attachStream(child.stdout, 'stdout')
  attachStream(child.stderr, 'stderr')
  child.once('error', err => {
    const msg = err instanceof Error ? err.message : String(err)
    logForDebugging(`${label}: ${command} ${msg}`, { level: 'warn' })
    push({ failed: new Error(`${label}: ${command} ${msg}`) })
  })
  child.once('close', (code, signal) => {
    push({ ended: { code, signal } })
  })

  const onAbort = () => {
    const didKill = killChild()
    queue.length = 0
    push({ failed: new Error(`${label}: ${command} aborted`) })
    if (didKill) {
      logForDebugging(`${label}: ${command} stopped: the op was aborted`)
    }
  }
  opts.signal?.addEventListener('abort', onAbort, { once: true })

  if (req.input !== undefined && child.stdin !== null) {
    child.stdin.once('error', () => {})
    child.stdin.end(req.input)
  }

  try {
    while (true) {
      const item = queue.shift()
      if (item === undefined) {
        await new Promise<void>(r => {
          wake = r
        })
        wake = undefined
        continue
      }
      if ('failed' in item) throw item.failed
      if ('ended' in item) {
        const { ended } = item
        logForDebugging(
          `${label}: ${command} ended (${ended.code ?? ended.signal}) in ${Date.now() - startedAt}ms, ${chunkCount} chunks`,
        )
        return ended
      }
      bufferedBytes -= item.text.length
      chunkCount += 1
      if (paused && bufferedBytes <= PROCESS_SPAWN_HIGH_WATER) {
        setFlow(true)
      }
      yield item
    }
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
    if (!killed && killChild()) {
      logForDebugging(
        `${label}: ${command} stopped after ${Date.now() - startedAt}ms: the stream was let go`,
      )
    }
  }
}

const HTTP_FETCH_MAX_REDIRECTS = 5
const SENSITIVE_CROSS_ORIGIN_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'cookie',
  'proxy-authorization',
])

const pluginSsrfLookup = createSsrfGuardedLookup({ allowLoopback: false })

export type GuardedHttpResponse = {
  status: number
  headers: Record<string, string>
  readTextUpTo: (maxBytes: number, signal: AbortSignal) => Promise<string>
  readBytesStrict: (
    limit: number,
    signal: AbortSignal,
    limitMessage: string,
  ) => Promise<Buffer>
  /** Official 2.1.333 (#170): optional chunked stream reader for `$.http.stream`. */
  streamText?: (signal: AbortSignal) => AsyncIterable<string>
  discard: () => void
}

export type GuardedHttpTransport = (
  url: URL,
  opts: {
    method: string
    headers: Record<string, string>
    body?: string | Buffer
    signal: AbortSignal
  },
) => Promise<GuardedHttpResponse>

let guardedHttpTransportOverride: GuardedHttpTransport | undefined

/** Test-only hook to stub the SSRF-guarded HTTP transport without external DNS. */
export function setGuardedHttpTransportForTests(
  transport: GuardedHttpTransport | undefined,
): void {
  guardedHttpTransportOverride = transport
}

function flattenIncomingHeaders(
  raw: http.IncomingHttpHeaders,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v
  }
  return out
}

function sendSsrfGuardedHttpRequest(
  targetUrl: URL,
  opts: {
    method: string
    headers: Record<string, string>
    body?: string | Buffer
    signal: AbortSignal
    dnsLookupOverride?: Parameters<typeof createSsrfGuardedLookup>[1]
  },
): Promise<GuardedHttpResponse> {
  if (guardedHttpTransportOverride) {
    return guardedHttpTransportOverride(targetUrl, {
      method: opts.method,
      headers: opts.headers,
      body: opts.body,
      signal: opts.signal,
    })
  }
  const lookupFn = opts.dnsLookupOverride
    ? createSsrfGuardedLookup({ allowLoopback: false }, opts.dnsLookupOverride)
    : pluginSsrfLookup
  return new Promise((resolveResponse, rejectResponse) => {
    if (opts.signal.aborted) {
      rejectResponse(new Error('aborted'))
      return
    }
    const isHttps = targetUrl.protocol === 'https:'
    const headers: Record<string, string> = { ...opts.headers }
    if (opts.body !== undefined) {
      const hasContentLength = Object.keys(headers).some(
        k => k.toLowerCase() === 'content-length',
      )
      if (!hasContentLength) {
        headers['content-length'] = String(Buffer.byteLength(opts.body))
      }
    }
    const bareHost = targetUrl.hostname.replace(/^\[|\]$/g, '')
    const reqOptions: https.RequestOptions = {
      protocol: targetUrl.protocol,
      hostname: bareHost,
      port: targetUrl.port || undefined,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: opts.method,
      headers,
      agent: false,
      lookup: lookupFn as unknown as http.ClientRequestArgs['lookup'],
      ...(isHttps && isIP(bareHost) === 0 ? { servername: bareHost } : {}),
    }
    let settled = false
    const req = (isHttps ? https : http).request(reqOptions, res => {
      if (settled) {
        res.resume()
        return
      }
      settled = true
      opts.signal.removeEventListener('abort', onAbort)
      const respHeaders = flattenIncomingHeaders(res.headers)
      const status = res.statusCode ?? 0

      const discard = (): void => {
        res.destroy()
      }

      const readTextUpTo = (
        maxBytes: number,
        signal: AbortSignal,
      ): Promise<string> =>
        new Promise((resolveText, rejectText) => {
          if (
            opts.method === 'HEAD' ||
            status === 204 ||
            status === 205 ||
            status === 304
          ) {
            res.resume()
            resolveText('')
            return
          }
          const chunks: Buffer[] = []
          let total = 0
          let done = false
          const finish = (err?: Error): void => {
            if (done) return
            done = true
            signal.removeEventListener('abort', onReadAbort)
            if (err) {
              res.destroy()
              rejectText(err)
            } else {
              resolveText(
                new TextDecoder().decode(Buffer.concat(chunks, total)),
              )
            }
          }
          const onReadAbort = (): void => finish(new Error('aborted'))
          if (signal.aborted) {
            finish(new Error('aborted'))
            return
          }
          signal.addEventListener('abort', onReadAbort, { once: true })
          res.on('data', (chunk: Buffer | string) => {
            if (done) return
            const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
            const remaining = maxBytes - total
            if (buf.byteLength >= remaining) {
              chunks.push(buf.subarray(0, remaining))
              total += remaining
              res.destroy()
              finish()
              return
            }
            chunks.push(buf)
            total += buf.byteLength
          })
          res.on('end', () => finish())
          res.on('close', () => finish())
          res.on('error', err => finish(err))
        })

      const readBytesStrict = (
        limit: number,
        signal: AbortSignal,
        limitMessage: string,
      ): Promise<Buffer> =>
        new Promise((resolveBuf, rejectBuf) => {
          const chunks: Buffer[] = []
          let total = 0
          let done = false
          const finish = (err?: Error): void => {
            if (done) return
            done = true
            signal.removeEventListener('abort', onReadAbort)
            if (err) {
              res.destroy()
              rejectBuf(err)
            } else {
              resolveBuf(Buffer.concat(chunks, total))
            }
          }
          const onReadAbort = (): void => finish(new Error('aborted'))
          if (signal.aborted) {
            finish(new Error('aborted'))
            return
          }
          signal.addEventListener('abort', onReadAbort, { once: true })
          res.on('data', (chunk: Buffer | string) => {
            if (done) return
            const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
            total += buf.byteLength
            if (total > limit) {
              finish(new Error(limitMessage))
              return
            }
            chunks.push(buf)
          })
          res.on('end', () => finish())
          res.on('error', err => finish(err))
        })

      const streamText = async function* (
        signal: AbortSignal,
      ): AsyncIterable<string> {
        if (
          opts.method === 'HEAD' ||
          status === 204 ||
          status === 205 ||
          status === 304
        ) {
          res.resume()
          return
        }
        const onStreamAbort = (): void => {
          res.destroy(new Error('aborted'))
        }
        if (signal.aborted) {
          res.destroy()
          throw new Error('aborted')
        }
        signal.addEventListener('abort', onStreamAbort, { once: true })
        try {
          for await (const chunk of res) {
            if (signal.aborted) throw new Error('aborted')
            const buf =
              typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
            yield buf.toString('utf8')
          }
        } finally {
          signal.removeEventListener('abort', onStreamAbort)
        }
      }

      resolveResponse({
        status,
        headers: respHeaders,
        readTextUpTo,
        readBytesStrict,
        streamText,
        discard,
      })
    })
    const onAbort = (): void => {
      if (!settled) {
        settled = true
        req.destroy()
        rejectResponse(new Error('aborted'))
      }
    }
    opts.signal.addEventListener('abort', onAbort, { once: true })
    req.on('error', err => {
      opts.signal.removeEventListener('abort', onAbort)
      if (!settled) {
        settled = true
        rejectResponse(err)
      }
    })
    if (opts.body !== undefined) {
      req.write(opts.body)
    }
    req.end()
  })
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  )
}

export async function fetchHttp(
  url: string,
  init?: Record<string, unknown>,
  plugin?: string,
): Promise<{
  ok: boolean
  status: number
  headers: Record<string, string>
  text: string
}> {
  const owner = plugin ?? ''
  const prefix = owner !== '' ? `${owner}: ` : ''
  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch {
    throw new Error(`${prefix}$.http.fetch: not a URL: ${String(url)}`)
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(
      `${prefix}$.http.fetch: ${parsedUrl.href} refused: http or https only`,
    )
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '') {
    throw new Error(
      `${prefix}$.http.fetch: ${parsedUrl.host} refused: credentials in the URL`,
    )
  }
  let authEntry: SessionAuthHandleEntry | undefined
  if (init?.auth !== undefined) {
    if (
      process.env.CLAUDE_CODE_EVAL_CONFINED === '1' ||
      Boolean(process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC)
    ) {
      throw new Error(
        `${prefix}$.http.fetch: refused: the session's credential is withheld: nonessential network traffic is disabled for this session`,
      )
    }
    authEntry = resolveSessionAuthHandle(owner, String(init.auth))
    if (authEntry === undefined) {
      throw new Error(
        `${prefix}$.http.fetch: unknown auth handle; $.session.authorize() mints one`,
      )
    }
  }
  // Official 2.1.333 (#170): support `{ base64 }` request bodies in addition to
  // string bodies, `timeoutMs` up to 10 minutes (`HTTP_FETCH_TIMEOUT_MAX_MS`),
  // and `redirect: 'manual'`.
  let decodedBody: string | Buffer | undefined
  if (typeof init?.body === 'string') {
    if (init.body.length > HTTP_FETCH_BODY_LIMIT) {
      throw new Error(
        `${prefix}$.http.fetch: ${parsedUrl.href} refused: a request body of ${init.body.length} characters is over the ${HTTP_FETCH_BODY_LIMIT}-character limit`,
      )
    }
    decodedBody = init.body
  } else if (
    isEventRecord(init?.body) &&
    typeof init.body.base64 === 'string'
  ) {
    const rawBuf = Buffer.from(init.body.base64, 'base64')
    if (rawBuf.byteLength > HTTP_FETCH_BODY_LIMIT) {
      throw new Error(
        `${prefix}$.http.fetch: ${parsedUrl.href} refused: a request body of ${rawBuf.byteLength} bytes is over the ${HTTP_FETCH_BODY_LIMIT}-byte limit`,
      )
    }
    decodedBody = rawBuf
  }
  const redirectMode = init?.redirect === 'manual' ? 'manual' : 'follow'
  const callerHeaders: Record<string, string> = {}
  if (isEventRecord(init?.headers)) {
    for (const [k, v] of Object.entries(init.headers)) {
      if (k.toLowerCase() === 'host') continue
      callerHeaders[k] = String(v)
    }
  }
  const authHeaderNames = new Set(
    Object.keys(authEntry?.headers ?? {}).map(k => k.toLowerCase()),
  )
  const mergedHeaders: Record<string, string> =
    authEntry !== undefined &&
    parsedUrl.protocol === 'https:' &&
    parsedUrl.host === authEntry.host
      ? { ...callerHeaders, ...authEntry.headers }
      : { ...callerHeaders }
  const timeoutMs =
    typeof init?.timeoutMs === 'number' &&
    Number.isFinite(init.timeoutMs) &&
    init.timeoutMs > 0
      ? Math.min(Math.floor(init.timeoutMs), HTTP_FETCH_TIMEOUT_MAX_MS)
      : HTTP_FETCH_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  timer.unref?.()
  try {
    let currentUrl = parsedUrl
    let currentMethod = (
      typeof init?.method === 'string' ? init.method : 'GET'
    ).toUpperCase()
    let currentMethodRaw: string | undefined =
      typeof init?.method === 'string' ? init.method : undefined
    let currentBody: string | Buffer | undefined = decodedBody
    let currentHeaders: Record<string, string> = { ...mergedHeaders }

    let response: GuardedHttpResponse | undefined
    for (let hop = 0; hop <= HTTP_FETCH_MAX_REDIRECTS; hop++) {
      // Fail fast on blocked literals/metadata hosts, then pin the validated IP
      // inside a single DNS lookup via node:http/https + createSsrfGuardedLookup
      // (eliminating DNS rebinding TOCTOU).
      if (
        isBlockedHostnameOrIp(currentUrl.hostname, { allowLoopback: false })
      ) {
        throw new Error(
          `${prefix}$.http.fetch: ${currentUrl.href} refused: Request blocked by SSRF guard: ${currentUrl.hostname} is a private/link-local/non-routable address`,
        )
      }
      try {
        response = await sendSsrfGuardedHttpRequest(currentUrl, {
          method: currentMethodRaw ?? currentMethod,
          headers: currentHeaders,
          body: currentBody,
          signal: controller.signal,
        })
      } catch (reqErr) {
        if (
          reqErr instanceof Error &&
          (reqErr as NodeJS.ErrnoException).code ===
            'ERR_HTTP_HOOK_BLOCKED_ADDRESS'
        ) {
          throw new Error(
            `${prefix}$.http.fetch: ${currentUrl.href} refused: ${reqErr.message}`,
          )
        }
        throw reqErr
      }

      if (!isRedirectStatus(response.status) || redirectMode === 'manual') {
        break
      }
      const location = response.headers.location
      if (!location) {
        break
      }
      if (hop === HTTP_FETCH_MAX_REDIRECTS) {
        response.discard()
        throw new Error(
          `${prefix}$.http.fetch: ${parsedUrl.href} refused: too many redirects (max ${HTTP_FETCH_MAX_REDIRECTS})`,
        )
      }
      let nextUrl: URL
      try {
        nextUrl = new URL(location, currentUrl)
      } catch {
        response.discard()
        throw new Error(
          `${prefix}$.http.fetch: ${parsedUrl.href} refused: invalid redirect URL`,
        )
      }
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        response.discard()
        throw new Error(
          `${prefix}$.http.fetch: ${nextUrl.href} refused: redirect must use http or https`,
        )
      }
      if (nextUrl.username !== '' || nextUrl.password !== '') {
        response.discard()
        throw new Error(
          `${prefix}$.http.fetch: ${nextUrl.host} refused: credentials in redirect URL`,
        )
      }
      if (
        currentUrl.protocol === 'https:' &&
        nextUrl.protocol === 'http:' &&
        authEntry !== undefined
      ) {
        response.discard()
        throw new Error(
          `${prefix}$.http.fetch: ${nextUrl.href} refused: HTTPS to HTTP redirect downgrade with credentials`,
        )
      }
      // Strip sensitive headers (x-api-key, authorization, cookie, auth handle headers) on cross-origin redirect
      if (nextUrl.origin !== currentUrl.origin) {
        const nextHeaders: Record<string, string> = {}
        for (const [k, v] of Object.entries(currentHeaders)) {
          const lower = k.toLowerCase()
          if (
            SENSITIVE_CROSS_ORIGIN_HEADERS.has(lower) ||
            authHeaderNames.has(lower)
          ) {
            continue
          }
          nextHeaders[k] = v
        }
        currentHeaders = nextHeaders
      }
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) &&
          currentMethod === 'POST')
      ) {
        currentMethod = 'GET'
        currentMethodRaw = 'GET'
        currentBody = undefined
      }
      response.discard()
      currentUrl = nextUrl
    }

    if (!response) {
      throw new Error(`${prefix}$.http.fetch: no response`)
    }
    const contentLength = Number(response.headers['content-length'])
    if (
      currentMethod !== 'HEAD' &&
      response.status !== 204 &&
      response.status !== 205 &&
      response.status !== 304 &&
      Number.isFinite(contentLength) &&
      contentLength > HTTP_FETCH_BODY_LIMIT
    ) {
      response.discard()
      throw new Error(
        `${prefix}$.http.fetch: ${currentUrl.href} refused: body of ${contentLength} bytes is over the ${HTTP_FETCH_BODY_LIMIT}-byte limit`,
      )
    }
    const text = await response.readTextUpTo(
      HTTP_FETCH_BODY_LIMIT,
      controller.signal,
    )
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      headers: response.headers,
      text,
    }
  } catch (err) {
    if (
      err instanceof Error &&
      err.message.startsWith(`${prefix}$.http.fetch:`)
    ) {
      throw err
    }
    if (timedOut) {
      throw new Error(
        `${prefix}$.http.fetch(${parsedUrl.href}) aborted: no complete answer within ${timeoutMs}ms`,
      )
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Official 2.1.333 (#170): `$.http.stream` — yields response text pieces as
 * they arrive and returns `{ ok, status, headers, text: '' }`.
 */
export async function* streamHttp(
  url: string,
  init?: Record<string, unknown>,
  plugin?: string,
  signal?: AbortSignal,
): AsyncGenerator<
  { text: string },
  {
    ok: boolean
    status: number
    headers: Record<string, string>
    text: string
  },
  unknown
> {
  const owner = plugin ?? ''
  const prefix = owner !== '' ? `${owner}: ` : ''
  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch {
    throw new Error(`${prefix}$.http.stream: not a URL: ${String(url)}`)
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(
      `${prefix}$.http.stream: ${parsedUrl.href} refused: http or https only`,
    )
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '') {
    throw new Error(
      `${prefix}$.http.stream: ${parsedUrl.host} refused: credentials in the URL`,
    )
  }
  if (isBlockedHostnameOrIp(parsedUrl.hostname, { allowLoopback: false })) {
    throw new Error(
      `${prefix}$.http.stream: ${parsedUrl.href} refused: Request blocked by SSRF guard: ${parsedUrl.hostname} is a private/link-local/non-routable address`,
    )
  }
  let authEntry: SessionAuthHandleEntry | undefined
  if (init?.auth !== undefined) {
    authEntry = resolveSessionAuthHandle(owner, String(init.auth))
    if (authEntry === undefined) {
      throw new Error(
        `${prefix}$.http.stream: unknown auth handle; $.session.authorize() mints one`,
      )
    }
  }
  let decodedBody: string | Buffer | undefined
  if (typeof init?.body === 'string') {
    decodedBody = init.body
  } else if (
    isEventRecord(init?.body) &&
    typeof init.body.base64 === 'string'
  ) {
    decodedBody = Buffer.from(init.body.base64, 'base64')
  }
  const callerHeaders: Record<string, string> = {}
  if (isEventRecord(init?.headers)) {
    for (const [k, v] of Object.entries(init.headers)) {
      if (k.toLowerCase() === 'host') continue
      callerHeaders[k] = String(v)
    }
  }
  const headers: Record<string, string> =
    authEntry !== undefined &&
    parsedUrl.protocol === 'https:' &&
    parsedUrl.host === authEntry.host
      ? { ...callerHeaders, ...authEntry.headers }
      : { ...callerHeaders }
  const timeoutMs =
    typeof init?.timeoutMs === 'number' &&
    Number.isFinite(init.timeoutMs) &&
    init.timeoutMs > 0
      ? Math.min(Math.floor(init.timeoutMs), HTTP_FETCH_TIMEOUT_MAX_MS)
      : HTTP_FETCH_TIMEOUT_MS
  const controller = new AbortController()
  const onParentAbort = (): void => controller.abort()
  signal?.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const method = (
      typeof init?.method === 'string' ? init.method : 'GET'
    ).toUpperCase()
    const response = await sendSsrfGuardedHttpRequest(parsedUrl, {
      method,
      headers,
      body: decodedBody,
      signal: controller.signal,
    })
    if (response.streamText) {
      for await (const chunk of response.streamText(controller.signal)) {
        if (chunk !== '') yield { text: chunk }
      }
    } else {
      const full = await response.readTextUpTo(
        HTTP_FETCH_BODY_LIMIT,
        controller.signal,
      )
      if (full !== '') yield { text: full }
    }
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      headers: response.headers,
      text: '',
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onParentAbort)
  }
}

export async function runAudioPlay(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<unknown> {
  const clip = input.clip
  if (!isEventRecord(input) || !isEventRecord(clip)) {
    throw new Error(
      '$.audio.play: clip must be { asset }, { url } or { base64, mime }',
    )
  }
  const present = (['asset', 'url', 'base64'] as const).filter(
    key => clip[key] !== undefined,
  )
  const kind = present[0]
  if (kind === undefined || present.length !== 1) {
    throw new Error(
      `$.audio.play: clip must carry exactly one of asset, url, base64 (got ${present.length === 0 ? 'none' : present.join(' and ')})`,
    )
  }
  if (typeof clip[kind] !== 'string' || clip[kind] === '') {
    throw new Error(`$.audio.play: clip.${kind} must be a non-empty string`)
  }
  if (kind === 'base64') {
    if (typeof clip.mime !== 'string') {
      throw new Error('$.audio.play: clip.mime must accompany clip.base64')
    }
    if (
      typeof clip.base64 === 'string' &&
      Buffer.byteLength(clip.base64, 'base64') > AUDIO_CLIP_BYTES
    ) {
      throw new Error(
        `$.audio.play: the clip is over ${AUDIO_CLIP_BYTES} bytes`,
      )
    }
  }
  if (kind === 'asset') {
    if (typeof clip.asset !== 'string') {
      throw new Error('$.audio.play: clip.asset must be a string')
    }
    if (typeof input.root !== 'string') {
      throw new Error('$.audio.play: the plugin has no directory')
    }
  }
  if (input.shouldLoop !== undefined && typeof input.shouldLoop !== 'boolean') {
    throw new Error('$.audio.play: options.shouldLoop must be a boolean')
  }
  if (
    input.gain !== undefined &&
    (typeof input.gain !== 'number' ||
      !Number.isFinite(input.gain) ||
      input.gain < 0 ||
      input.gain > AUDIO_GAIN_MAX)
  ) {
    throw new Error(
      `$.audio.play: options.gain must be a number from 0 to ${AUDIO_GAIN_MAX}`,
    )
  }
  const owner = plugin ?? ''
  const running = fhState().audioPlays.get(owner) ?? 0
  if (running >= AUDIO_PLAYS_AT_ONCE) {
    throw new Error(
      `${owner}: $.audio.play: refused: ${AUDIO_PLAYS_AT_ONCE} plays are going at once`,
    )
  }
  if (kind === 'asset') {
    const asset = String(clip.asset)
    const rootDir = resolve(String(input.root))
    const resolvedAsset = resolve(rootDir, asset)
    const rel = relative(rootDir, resolvedAsset)
    if (
      asset.trim() === '' ||
      isAbsolute(asset) ||
      rel === '..' ||
      rel.startsWith(`..${sep}`) ||
      asset.split(/[\\/]/).includes('..')
    ) {
      throw new Error(
        `$.audio.play: asset must be a path inside the plugin's directory (got ${JSON.stringify(asset)})`,
      )
    }
    try {
      const [realRoot, realAsset] = await Promise.all([
        realpath(rootDir),
        realpath(resolvedAsset),
      ])
      const realRel = relative(realRoot, realAsset)
      if (
        realRel === '..' ||
        realRel.startsWith(`..${sep}`) ||
        isAbsolute(realRel)
      ) {
        throw new Error(
          `$.audio.play: asset symlink escapes the plugin's directory (got ${JSON.stringify(asset)})`,
        )
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('$.audio.play:')) {
        throw err
      }
      throw new Error(
        `$.audio.play: asset could not be verified inside the plugin's directory (got ${JSON.stringify(asset)})`,
      )
    }
  }
  fhState().audioPlays.set(owner, running + 1)
  try {
    return await playAudioClip(input, owner)
  } finally {
    fhState().audioPlays.set(owner, (fhState().audioPlays.get(owner) ?? 1) - 1)
  }
}

function audioExtensionOf(mime: string): string {
  switch (mime.split(';')[0]?.trim().toLowerCase()) {
    case 'audio/mpeg':
    case 'audio/mp3':
      return 'mp3'
    case 'audio/wav':
    case 'audio/x-wav':
    case 'audio/wave':
      return 'wav'
    case 'audio/aac':
      return 'aac'
    case 'audio/ogg':
      return 'ogg'
    default:
      return 'audio'
  }
}

async function materializeAudioClip(
  input: Record<string, unknown>,
  _plugin: string,
): Promise<{ file: string; cleanup: () => Promise<void> }> {
  const clip = input.clip as Record<string, unknown>
  if (typeof clip.asset === 'string') {
    const rootDir = resolve(String(input.root))
    const [realRoot, realAsset] = await Promise.all([
      realpath(rootDir),
      realpath(resolve(rootDir, clip.asset)),
    ])
    const realRel = relative(realRoot, realAsset)
    if (
      realRel === '..' ||
      realRel.startsWith(`..${sep}`) ||
      isAbsolute(realRel)
    ) {
      throw new Error(
        `$.audio.play: asset symlink escapes the plugin's directory (got ${JSON.stringify(clip.asset)})`,
      )
    }
    return {
      file: realAsset,
      cleanup: async () => {},
    }
  }
  const { mkdtemp, rm, writeFile } = await import('fs/promises')
  const { tmpdir } = await import('os')
  const dir = await mkdtemp(join(tmpdir(), 'claude-audio-'))
  try {
    let bytes: Buffer
    let ext = 'audio'
    if (typeof clip.url === 'string') {
      let currentUrl: URL
      try {
        currentUrl = new URL(clip.url)
      } catch {
        throw new Error(`$.audio.play: invalid clip.url: ${clip.url}`)
      }
      if (currentUrl.protocol !== 'https:') {
        throw new Error(
          `$.audio.play: clip.url refused: only https:// URLs are allowed`,
        )
      }
      if (currentUrl.username !== '' || currentUrl.password !== '') {
        throw new Error(
          `$.audio.play: clip.url refused: credentials in URL are not allowed`,
        )
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), HTTP_FETCH_TIMEOUT_MS)
      timer.unref?.()
      const callerSignal = isAbortSignal(input.signal)
        ? input.signal
        : undefined
      const onCallerAbort = () => controller.abort()
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
      if (callerSignal?.aborted) controller.abort()
      try {
        let response: GuardedHttpResponse | undefined
        for (let hop = 0; hop <= HTTP_FETCH_MAX_REDIRECTS; hop++) {
          if (
            isBlockedHostnameOrIp(currentUrl.hostname, { allowLoopback: false })
          ) {
            throw new Error(
              `$.audio.play: clip.url refused: Request blocked by SSRF guard: ${currentUrl.hostname} is a private/link-local/non-routable address`,
            )
          }
          response = await sendSsrfGuardedHttpRequest(currentUrl, {
            method: 'GET',
            headers: {},
            signal: controller.signal,
          })
          if (!isRedirectStatus(response.status)) break
          const loc = response.headers.location
          if (!loc) break
          if (hop === HTTP_FETCH_MAX_REDIRECTS) {
            response.discard()
            throw new Error(
              `$.audio.play: clip.url exceeded max redirects (${HTTP_FETCH_MAX_REDIRECTS})`,
            )
          }
          let nextUrl: URL
          try {
            nextUrl = new URL(loc, currentUrl)
          } catch {
            response.discard()
            throw new Error(
              `$.audio.play: clip.url redirect refused: invalid redirect URL`,
            )
          }
          if (nextUrl.protocol !== 'https:') {
            response.discard()
            throw new Error(
              `$.audio.play: clip.url redirect refused: only https:// URLs are allowed`,
            )
          }
          if (nextUrl.username !== '' || nextUrl.password !== '') {
            response.discard()
            throw new Error(
              `$.audio.play: clip.url redirect refused: credentials in URL are not allowed`,
            )
          }
          response.discard()
          currentUrl = nextUrl
        }
        if (!response) {
          throw new Error('$.audio.play: no response fetching clip.url')
        }
        const declaredLen = Number(response.headers['content-length'])
        if (Number.isFinite(declaredLen) && declaredLen > AUDIO_CLIP_BYTES) {
          response.discard()
          throw new Error(
            `$.audio.play: the clip is over ${AUDIO_CLIP_BYTES} bytes`,
          )
        }
        bytes = await response.readBytesStrict(
          AUDIO_CLIP_BYTES,
          controller.signal,
          `$.audio.play: the clip is over ${AUDIO_CLIP_BYTES} bytes`,
        )
        const mime = response.headers['content-type'] ?? ''
        ext = audioExtensionOf(mime)
      } finally {
        clearTimeout(timer)
        callerSignal?.removeEventListener('abort', onCallerAbort)
      }
    } else {
      bytes = Buffer.from(String(clip.base64), 'base64')
      ext = audioExtensionOf(String(clip.mime ?? ''))
    }
    if (bytes.byteLength > AUDIO_CLIP_BYTES) {
      throw new Error(
        `$.audio.play: the clip is over ${AUDIO_CLIP_BYTES} bytes`,
      )
    }
    const file = join(dir, `clip.${ext}`)
    await writeFile(file, bytes)
    return {
      file,
      cleanup: () => rm(dir, { recursive: true, force: true }).catch(() => {}),
    }
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}

function spawnPluginAudio(
  command: string,
  args: string[],
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = childProcessSpawn(command, args, {
      stdio: 'ignore',
      windowsHide: true,
    })
    let stopped = false
    const onAbort = () => {
      stopped = true
      child.kill('SIGTERM')
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    child.once('error', error => {
      signal?.removeEventListener('abort', onAbort)
      reject(
        new Error(`${command} failed to start: ${(error as Error).message}`),
      )
    })
    child.once('exit', code => {
      signal?.removeEventListener('abort', onAbort)
      if (code === 0 || stopped) resolvePromise()
      else reject(new Error(`${command} exited ${code ?? 'by signal'}`))
    })
  })
}

/** densable `yzn` — Web Audio, else macOS `afplay`, else no-op. */
async function playAudioClip(
  input: Record<string, unknown>,
  _plugin: string,
): Promise<undefined> {
  const AudioCtor = (globalThis as { Audio?: new (src: string) => unknown })
    .Audio
  if (typeof AudioCtor === 'function') return undefined
  if (process.platform !== 'darwin') return undefined
  const signal = isAbortSignal(input.signal) ? input.signal : undefined
  const { file, cleanup } = await materializeAudioClip(input, _plugin)
  const gain = typeof input.gain === 'number' ? ['-v', String(input.gain)] : []
  try {
    do {
      if (signal?.aborted) return undefined
      await spawnPluginAudio('afplay', [...gain, file], signal)
    } while (
      input.shouldLoop === true &&
      signal !== undefined &&
      !signal.aborted
    )
  } finally {
    await cleanup()
  }
  return undefined
}

export function runAudioSpeak(
  input: Record<string, unknown>,
  _plugin?: string,
): Promise<unknown> {
  if (!isEventRecord(input)) {
    throw new Error('$.audio.speak: text must be a non-empty string')
  }
  if (typeof input.text !== 'string' || input.text.trim() === '') {
    throw new Error('$.audio.speak: text must be a non-empty string')
  }
  if (input.text.length > HOST_TEXT_LIMIT) {
    throw new Error(`$.audio.speak: text over ${HOST_TEXT_LIMIT} characters`)
  }
  if (input.voice !== undefined && typeof input.voice !== 'string') {
    throw new Error('$.audio.speak: voice must be a string when given')
  }
  if (process.platform === 'darwin') {
    const { spawnSync } =
      require('child_process') as typeof import('child_process')
    const argv =
      typeof input.voice === 'string'
        ? ['-v', input.voice, '--', input.text]
        : ['--', input.text]
    spawnSync('say', argv, { stdio: 'ignore' })
    return Promise.resolve({ via: 'system' })
  }
  throw new Error(`$.audio.speak: no speech synthesizer on ${process.platform}`)
}

/** densable `u1n` — walk parents via project-memory files. */
export async function runFsAncestors(
  input: Record<string, unknown>,
  _plugin?: string,
): Promise<
  Array<{
    dir: string
    name: string
    content: string
    parts: Array<{ path: string; content: string }>
  }>
> {
  const names = input.names
  if (!Array.isArray(names)) {
    throw new Error('takes names, a list of relative .md file names')
  }
  for (const field of ['of', 'below'] as const) {
    const value = input[field]
    if (value !== undefined && (typeof value !== 'string' || value === '')) {
      throw new Error(`takes ${field}, a path, when given`)
    }
  }
  for (const name of names) {
    if (typeof name !== 'string' || !name.toLowerCase().endsWith('.md')) {
      throw new Error(
        `takes names, each a .md file name (${JSON.stringify(name)})`,
      )
    }
    if (isAbsolute(name) || name.split(/[\\/]/).includes('..')) {
      throw new Error(`takes names, each relative with no ".." (${name})`)
    }
  }
  const { isSettingSourceEnabled } = await import('../../settings/constants.js')
  if (!isSettingSourceEnabled('projectSettings')) return []
  if (process.env.CLAUDE_CODE_REMOTE) return []
  const { processMemoryFile } = await import('../../claudemd.js')
  const root = await resolvePluginFsBaseCwd(input.cwd)
  if (typeof input.of === 'string' && input.of !== '') {
    await refusePluginFsNetworkPath(input.of, 'fs.ancestors', _plugin, root)
  } else {
    await refusePluginFsNetworkPath(root, 'fs.ancestors', _plugin, root)
  }
  if (typeof input.below === 'string' && input.below !== '') {
    await refusePluginFsNetworkPath(input.below, 'fs.ancestors', _plugin, root)
  }
  const target =
    typeof input.of === 'string' && input.of !== ''
      ? resolve(root, input.of)
      : root
  const start = target === root ? root : dirname(target)
  const resolvedBelow =
    typeof input.below === 'string' && input.below !== ''
      ? resolve(root, input.below)
      : undefined
  const below =
    resolvedBelow !== undefined
      ? resolvedBelow.endsWith(sep)
        ? resolvedBelow
        : `${resolvedBelow}${sep}`
      : undefined
  const dirs: string[] = []
  let dir = start
  const seen = new Set<string>()
  while (!seen.has(dir)) {
    seen.add(dir)
    if (below !== undefined && !dir.startsWith(below)) break
    dirs.push(dir)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const found: Array<{
    dir: string
    name: string
    content: string
    parts: Array<{ path: string; content: string }>
  }> = []
  for (const current of dirs.reverse()) {
    for (const name of names) {
      if (typeof name !== 'string') continue
      const parts = await processMemoryFile(
        join(current, name),
        'Project',
        new Set(),
        false,
      )
      if (parts.length === 0) continue
      found.push({
        dir: current,
        name,
        content: parts.map(part => part.content).join('\n\n'),
        parts: parts.map(part => ({ path: part.path, content: part.content })),
      })
    }
  }
  return found
}

// ---------------------------------------------------------------------------
// #133: Held long-lived child processes — `$.process.{open,send,end,read,signal,close}`
// ---------------------------------------------------------------------------

/** Gold `$Me` — per-send byte limit (4 MiB). */
export const PROCESS_SEND_MAX_BYTES = 4 * 1024 * 1024

/** Gold `Te` — queued send backpressure caps (256 calls / 16 MiB). */
export const PROCESS_QUEUE_MAX_CALLS = 256
export const PROCESS_QUEUE_MAX_BYTES = 4 * PROCESS_SEND_MAX_BYTES

/** Gold `Se` — 10 allowed signals for `$.process.signal`. */
export const PROCESS_ALLOWED_SIGNALS = [
  'SIGTERM',
  'SIGKILL',
  'SIGINT',
  'SIGHUP',
  'SIGQUIT',
  'SIGUSR1',
  'SIGUSR2',
  'SIGSTOP',
  'SIGCONT',
  'SIGWINCH',
] as const

export type ProcessAllowedSignal = (typeof PROCESS_ALLOWED_SIGNALS)[number]

/** Gold `Token<'process', 'child'>`. */
export type ProcessChildToken = string & {
  readonly __token: readonly ['process', 'child']
}

export type ChildSubject = {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly sandbox?: true
  readonly pid?: number
}

export type ChildPiece =
  | { stream: 'stdout' | 'stderr'; text: string }
  | { stream: 'stdout' | 'stderr'; base64: string }
  | { exit: { code: number | null; signal: NodeJS.Signals | null } }

type HeldChildQueueEntry =
  | { kind: 'chunk'; stream: 'stdout' | 'stderr'; bytes: Buffer }
  | { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null }
  | { kind: 'error'; error: Error }

type HeldChildRecord = {
  token: ProcessChildToken
  environmentId: string
  plugin: string
  subject: ChildSubject
  child: ChildProcess
  isSandboxed: boolean
  isDetachedGroup: boolean
  closed: boolean
  stdinEnded: boolean
  exited: boolean
  exitDelivered: boolean
  exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null
  readQueue: HeldChildQueueEntry[]
  readWaiters: Array<() => void>
  queuedSendCalls: number
  queuedSendBytes: number
  sendChain: Promise<void>
}

const heldChildren = new Map<string, HeldChildRecord>()
let heldChildCleanupRegistered = false

function ensureHeldChildCleanupRegistered(): void {
  if (heldChildCleanupRegistered) return
  heldChildCleanupRegistered = true
  registerCleanup(async () => {
    await closeAllHeldProcesses('exit')
  })
}

export function validateProcessOpenRequest(req: unknown): string | undefined {
  if (!isEventRecord(req)) {
    return 'takes { argv, cwd?, env?, sandbox? }'
  }
  if (req.input !== undefined) {
    return 'takes no input: $.process.send does'
  }
  return validateProcessSpawnRequest(req)
}

export function validateProcessSendArgs(args: unknown): string | undefined {
  if (!isEventRecord(args)) {
    return 'takes { token, text } or { token, base64 }'
  }
  if (typeof args.token !== 'string' || args.token === '') {
    return 'takes { token, text } or { token, base64 }'
  }
  const hasBase64 = args.base64 !== undefined
  const hasText = args.text !== undefined
  if (hasBase64) {
    if (typeof args.base64 !== 'string') {
      return 'takes { token, text } or { token, base64 }'
    }
    const buf = Buffer.from(args.base64, 'base64')
    if (buf.byteLength > PROCESS_SEND_MAX_BYTES) {
      return `takes up to ${PROCESS_SEND_MAX_BYTES} bytes`
    }
    if (buf.toString('base64') !== args.base64) {
      return 'takes bytes as { base64 }'
    }
    return undefined
  }
  if (!hasText || typeof args.text !== 'string') {
    return 'takes { token, text } or { token, base64 }'
  }
  if (Buffer.byteLength(args.text, 'utf8') > PROCESS_SEND_MAX_BYTES) {
    return `takes up to ${PROCESS_SEND_MAX_BYTES} bytes`
  }
  return undefined
}

export function validateProcessReadArgs(args: unknown): string | undefined {
  if (!isEventRecord(args) || typeof args.token !== 'string' || !args.token) {
    return 'takes { token, as? }'
  }
  const as = args.as ?? 'text'
  if (as !== 'text' && as !== 'bytes') {
    return "as is 'text' or 'bytes'"
  }
  return undefined
}

export function validateProcessSignalArgs(args: unknown): string | undefined {
  if (!isEventRecord(args) || typeof args.token !== 'string' || !args.token) {
    return 'takes { token, signal, to? }'
  }
  if (
    typeof args.signal !== 'string' ||
    !(PROCESS_ALLOWED_SIGNALS as readonly string[]).includes(args.signal)
  ) {
    return `signal is one of ${PROCESS_ALLOWED_SIGNALS.join(', ')}`
  }
  const to = args.to ?? 'child'
  if (to !== 'child' && to !== 'group') {
    return "to is 'child' or 'group'"
  }
  return undefined
}

function resolveHeldChild(
  token: unknown,
  environmentId: string,
  op: string,
): HeldChildRecord {
  if (typeof token !== 'string' || token === '') {
    throw new Error(`${environmentId}: $.${op}: invalid process token`)
  }
  const rec = heldChildren.get(token)
  if (!rec || rec.closed || rec.environmentId !== environmentId) {
    throw new Error(`${environmentId}: $.${op}: unknown or closed child token`)
  }
  return rec
}

function wakeHeldReaders(rec: HeldChildRecord): void {
  while (rec.readWaiters.length > 0) {
    const fn = rec.readWaiters.shift()
    fn?.()
  }
}

export async function openHeldProcess(
  req: {
    argv: string[]
    cwd?: string
    env?: Record<string, string>
    sandbox?: boolean
    terminal?: boolean
  },
  plugin: string,
  environmentId: string = plugin,
  opts: { cwd?: string } = {},
): Promise<{ token: ProcessChildToken; pid?: number; subject: ChildSubject }> {
  ensureHeldChildCleanupRegistered()
  const problem = validateProcessOpenRequest(req)
  if (problem !== undefined) {
    throw new Error(`${plugin}: $.process.open: ${problem}`)
  }
  const [command = '', ...args] = req.argv
  const baseCwd = opts.cwd ?? (await resolvePluginFsBaseCwd())
  const resolvedCwd =
    req.cwd === undefined ? baseCwd : resolve(baseCwd, req.cwd)
  const spawnEnv: NodeJS.ProcessEnv = buildHostScopedProcessEnv()
  if (req.env) {
    for (const [k, v] of Object.entries(req.env)) {
      if (isPluginBlockedProcessEnvVar(k, v)) {
        throw new Error(
          `${plugin}: $.process.open: refused: env var ${k} is blocked by host rule`,
        )
      }
      spawnEnv[k] = v
    }
  }
  let spawnBin = command
  let spawnArgs = args
  let spawnEnvFinal: NodeJS.ProcessEnv = spawnEnv
  const isSandboxed = req.sandbox === true
  if (isSandboxed) {
    const wrapped = await buildSandboxedPluginCommand(
      req.argv,
      req.env ?? {},
      true,
    )
    spawnBin = wrapped.shell
    spawnArgs = wrapped.args
    if (wrapped.isolatedKeys.length > 0) {
      const nextEnv: NodeJS.ProcessEnv = { ...spawnEnv }
      for (const k of wrapped.isolatedKeys) delete nextEnv[k]
      Object.assign(nextEnv, wrapped.carrierEnv)
      spawnEnvFinal = nextEnv
    }
  } else {
    const isolated = isolatePluginChildEnv(
      spawnBin,
      spawnArgs,
      spawnEnv,
      req.env ? new Set(Object.keys(req.env)) : undefined,
    )
    spawnBin = isolated.bin
    spawnArgs = isolated.args
    spawnEnvFinal = isolated.env
  }
  const isDetachedGroup = process.platform !== 'win32'
  const child = childProcessSpawn(spawnBin, spawnArgs, {
    cwd: resolvedCwd,
    env: spawnEnvFinal,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: isDetachedGroup,
  })
  const token = `hch_${randomUUID().replace(/-/g, '')}` as ProcessChildToken
  const pid = isSandboxed ? undefined : child.pid
  const subject: ChildSubject = Object.freeze({
    argv: Object.freeze([...req.argv]),
    cwd: resolvedCwd,
    ...(isSandboxed ? { sandbox: true as const } : {}),
    ...(pid !== undefined ? { pid } : {}),
  })
  const rec: HeldChildRecord = {
    token,
    environmentId,
    plugin,
    subject,
    child,
    isSandboxed,
    isDetachedGroup,
    closed: false,
    stdinEnded: false,
    exited: false,
    exitDelivered: false,
    exitInfo: null,
    readQueue: [],
    readWaiters: [],
    queuedSendCalls: 0,
    queuedSendBytes: 0,
    sendChain: Promise.resolve(),
  }
  heldChildren.set(token, rec)

  child.stdin?.on('error', () => {
    // Ignore EPIPE when child exits while writing
  })
  child.stdout?.on('data', (chunk: Buffer | string) => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    rec.readQueue.push({ kind: 'chunk', stream: 'stdout', bytes })
    wakeHeldReaders(rec)
  })
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    rec.readQueue.push({ kind: 'chunk', stream: 'stderr', bytes })
    wakeHeldReaders(rec)
  })
  child.once('error', err => {
    rec.readQueue.push({ kind: 'error', error: err })
    wakeHeldReaders(rec)
  })
  child.once('close', (code, signal) => {
    rec.exited = true
    rec.exitInfo = { code: code ?? null, signal: signal ?? null }
    rec.readQueue.push({
      kind: 'exit',
      code: code ?? null,
      signal: signal ?? null,
    })
    wakeHeldReaders(rec)
  })

  return {
    token,
    ...(pid !== undefined ? { pid } : {}),
    subject,
  }
}

export async function sendHeldProcess(
  args: { token: string; text?: string; base64?: string },
  environmentId: string,
): Promise<void> {
  const problem = validateProcessSendArgs(args)
  if (problem !== undefined) {
    throw new Error(`${environmentId}: $.process.send: ${problem}`)
  }
  const rec = resolveHeldChild(args.token, environmentId, 'process.send')
  if (rec.stdinEnded) {
    throw new Error(`${environmentId}: $.process.send: stdin is already closed`)
  }
  const payload =
    args.base64 !== undefined
      ? Buffer.from(args.base64, 'base64')
      : Buffer.from(args.text ?? '', 'utf8')
  const byteLen = payload.byteLength
  if (
    rec.queuedSendCalls + 1 > PROCESS_QUEUE_MAX_CALLS ||
    rec.queuedSendBytes + byteLen > PROCESS_QUEUE_MAX_BYTES
  ) {
    throw new Error(
      `${environmentId}: $.process.send: send queue limit exceeded (${PROCESS_QUEUE_MAX_CALLS} calls / ${PROCESS_QUEUE_MAX_BYTES} bytes)`,
    )
  }
  rec.queuedSendCalls += 1
  rec.queuedSendBytes += byteLen

  const opPromise = rec.sendChain.then(
    () =>
      new Promise<void>((resolveWrite, rejectWrite) => {
        if (rec.closed || rec.stdinEnded || !rec.child.stdin) {
          rejectWrite(
            new Error(`${environmentId}: $.process.send: stdin is not open`),
          )
          return
        }
        try {
          rec.child.stdin.write(payload, err => {
            if (err) rejectWrite(err)
            else resolveWrite()
          })
        } catch (err) {
          rejectWrite(err instanceof Error ? err : new Error(String(err)))
        }
      }),
  )
  rec.sendChain = opPromise.catch(() => {})
  try {
    await opPromise
  } finally {
    rec.queuedSendCalls = Math.max(0, rec.queuedSendCalls - 1)
    rec.queuedSendBytes = Math.max(0, rec.queuedSendBytes - byteLen)
  }
}

export async function endHeldProcess(
  args: { token: string },
  environmentId: string,
): Promise<void> {
  const rec = resolveHeldChild(args.token, environmentId, 'process.end')
  await rec.sendChain.catch(() => {})
  if (!rec.stdinEnded) {
    rec.stdinEnded = true
    rec.child.stdin?.end()
  }
}

export async function readHeldProcess(
  args: { token: string; as?: 'text' | 'bytes' },
  environmentId: string,
): Promise<ChildPiece> {
  const problem = validateProcessReadArgs(args)
  if (problem !== undefined) {
    throw new Error(`${environmentId}: $.process.read: ${problem}`)
  }
  const rec = resolveHeldChild(args.token, environmentId, 'process.read')
  const as = args.as ?? 'text'

  while (true) {
    const next = rec.readQueue.shift()
    if (next !== undefined) {
      if (next.kind === 'error') {
        throw next.error
      }
      if (next.kind === 'exit') {
        rec.exitDelivered = true
        return { exit: { code: next.code, signal: next.signal } }
      }
      if (as === 'bytes') {
        return {
          stream: next.stream,
          base64: next.bytes.toString('base64'),
        }
      }
      return {
        stream: next.stream,
        text: next.bytes.toString('utf8'),
      }
    }
    if (rec.exitDelivered && rec.exitInfo !== null) {
      return { exit: rec.exitInfo }
    }
    if (rec.closed) {
      return {
        exit: rec.exitInfo ?? { code: null, signal: 'SIGTERM' },
      }
    }
    await new Promise<void>(resolveWait => {
      rec.readWaiters.push(resolveWait)
    })
  }
}

export async function signalHeldProcess(
  args: { token: string; signal: ProcessAllowedSignal; to?: 'child' | 'group' },
  environmentId: string,
): Promise<void> {
  const problem = validateProcessSignalArgs(args)
  if (problem !== undefined) {
    throw new Error(`${environmentId}: $.process.signal: ${problem}`)
  }
  const rec = resolveHeldChild(args.token, environmentId, 'process.signal')
  const to = args.to ?? 'child'
  const isWindows = process.platform === 'win32'
  if (
    (isWindows || rec.isSandboxed) &&
    args.signal !== 'SIGTERM' &&
    args.signal !== 'SIGKILL'
  ) {
    throw new Error(
      `${environmentId}: $.process.signal: takes SIGTERM or SIGKILL alone here`,
    )
  }
  if (isWindows && to === 'group') {
    throw new Error(
      `${environmentId}: $.process.signal: leads no group on Windows`,
    )
  }
  const pid = rec.child.pid
  if (pid === undefined) return
  try {
    if (to === 'group' && rec.isDetachedGroup) {
      process.kill(-pid, args.signal)
    } else {
      process.kill(pid, args.signal)
    }
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? (err as { code?: unknown }).code
        : undefined
    if (code !== 'ESRCH') {
      throw err
    }
  }
}

async function teardownHeldChild(
  rec: HeldChildRecord,
  reason: 'close' | 'unload' | 'exit' = 'close',
): Promise<void> {
  if (rec.closed) return
  rec.closed = true
  heldChildren.delete(rec.token)
  try {
    rec.child.stdin?.destroy()
  } catch {
    // ignore
  }
  if (!rec.exited && rec.child.pid !== undefined) {
    try {
      if (rec.isDetachedGroup && process.platform !== 'win32') {
        process.kill(-rec.child.pid, 'SIGTERM')
      } else {
        rec.child.kill('SIGTERM')
      }
    } catch {
      // already gone
    }
    const graceMs = reason === 'exit' ? 100 : 300
    const exitedEarly = await Promise.race([
      new Promise<boolean>(resolveExit => {
        if (rec.exited) {
          resolveExit(true)
          return
        }
        rec.child.once('close', () => resolveExit(true))
      }),
      new Promise<boolean>(resolveTimeout => {
        const timer = setTimeout(() => resolveTimeout(false), graceMs)
        timer.unref?.()
      }),
    ])
    if (!exitedEarly && rec.child.pid !== undefined) {
      try {
        if (rec.isDetachedGroup && process.platform !== 'win32') {
          process.kill(-rec.child.pid, 'SIGKILL')
        } else {
          rec.child.kill('SIGKILL')
        }
      } catch {
        // already gone
      }
    }
  }
  wakeHeldReaders(rec)
}

export async function closeHeldProcess(
  args: { token: string },
  environmentId: string,
): Promise<void> {
  if (typeof args.token !== 'string' || args.token === '') {
    throw new Error(`${environmentId}: $.process.close: invalid process token`)
  }
  const rec = heldChildren.get(args.token)
  if (!rec || rec.environmentId !== environmentId) {
    return
  }
  await teardownHeldChild(rec, 'close')
}

export async function closeHeldProcessesForEnvironment(
  environmentId: string,
): Promise<void> {
  const targets = [...heldChildren.values()].filter(
    rec => rec.environmentId === environmentId,
  )
  await Promise.all(targets.map(rec => teardownHeldChild(rec, 'unload')))
}

export async function closeAllHeldProcesses(
  reason: 'unload' | 'exit' = 'unload',
): Promise<void> {
  const targets = [...heldChildren.values()]
  await Promise.all(targets.map(rec => teardownHeldChild(rec, reason)))
}

export function getActiveHeldProcessCount(environmentId?: string): number {
  if (environmentId === undefined) return heldChildren.size
  let count = 0
  for (const rec of heldChildren.values()) {
    if (rec.environmentId === environmentId) count += 1
  }
  return count
}

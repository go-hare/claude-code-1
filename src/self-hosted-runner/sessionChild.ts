/**
 * densable 2.1.224 session child spawn helpers (sjv / Njv / tBh / fff / xWl / AFi).
 * Pure recovered surface — full process lifecycle lives in sessionHandler.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import {
  isAnthropicManagedGitActiveForPhase,
  shouldSkipAgentProxyGitSetupInChildSession,
  stripAnthropicManagedGitEnv,
  type WrapperScriptPhase,
} from '../utils/agentProxy/ghShim.js'
import {
  RUNNER_WRAPPER_REQUIRED_ENV_VARS,
  sessionChildProxyEnvOverlay,
} from './egressProxyAuth.js'

/** Official 2.1.353: stand-in token prefix used inside Bash sandbox when `--hide-token-from-sandbox` is enabled. */
export const SANDBOX_STANDIN_SESSION_TOKEN_PREFIX = 'sk-ant-sandbox-standin-'

/**
 * Official 2.1.353: derive a non-secret stand-in session token for sandboxed
 * Bash commands so the real session token is never exposed inside the sandbox.
 */
export function createSandboxStandinToken(sessionId: string): string {
  const digest = createHash('sha256')
    .update(`sandbox-standin:${sessionId}`)
    .digest('hex')
    .slice(0, 32)
  return `${SANDBOX_STANDIN_SESSION_TOKEN_PREFIX}${digest}`
}

/**
 * Official 2.1.353: apply `--hide-token-from-sandbox` (non-Windows) to a
 * sandboxed child environment by replacing raw session token values with a
 * deterministic stand-in token.
 */
export function applyHideTokenFromSandboxEnv(
  env: Record<string, string | undefined>,
  opts: {
    enabled: boolean
    sessionId: string
    rawToken: string
    platform?: NodeJS.Platform
  },
): { env: Record<string, string | undefined>; standinToken?: string } {
  const platform = opts.platform ?? process.platform
  if (!opts.enabled || platform === 'win32' || !opts.rawToken) {
    return { env }
  }
  const standinToken = createSandboxStandinToken(opts.sessionId)
  const next: Record<string, string | undefined> = { ...env }
  if (next.CLAUDE_CODE_SESSION_ACCESS_TOKEN === opts.rawToken) {
    next.CLAUDE_CODE_SESSION_ACCESS_TOKEN = standinToken
  }
  if (next.ANTHROPIC_AUTH_TOKEN === opts.rawToken) {
    next.ANTHROPIC_AUTH_TOKEN = standinToken
  }
  if (next.CLAUDE_CODE_OAUTH_TOKEN === opts.rawToken) {
    next.CLAUDE_CODE_OAUTH_TOKEN = standinToken
  }
  next.CLAUDE_CODE_HIDE_TOKEN_FROM_SANDBOX = '1'
  return { env: next, standinToken }
}

/** Official 2.1.345 (#262, #267) — threshold above which bulky CLI args spill to --session-args-file */
export const SESSION_ARGS_FILE_THRESHOLD_BYTES = 32_768
export const SESSION_ARGS_FILE_NAME = 'session-args.json'

/** Official 2.1.345 (#267) — exact error prefix when --session-args-file cannot be used */
export function formatSessionArgsFileError(detail: string): string {
  return `Claude Code did not start: It could not use the file that --session-args-file names, an option that only a self-hosted runner sets. A wrapper script or command hook that starts Claude Code must pass on --session-args-file, --sdk-url, and CLAUDE_CONFIG_DIR unchanged, must let Claude Code read the file, and must start this version of Claude Code or newer. (${detail})`
}

const SPILLABLE_SESSION_FLAGS = new Set([
  '--tools',
  '--allowedTools',
  '--allowed-tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--append-system-prompt',
  '--system-prompt',
  '--agents',
])

/**
 * Official 2.1.345 (#262, #267) — write bulky child args (e.g. very long tool
 * lists that would exceed OS ARG_MAX / E2BIG) into `<configDir>/session-args.json`
 * and return a compact argv containing `--session-args-file <path>`.
 */
export async function maybeSpillArgsToSessionArgsFile(opts: {
  configDir: string
  argv: string[]
  thresholdBytes?: number
  onDebug?: (msg: string) => void
}): Promise<string[]> {
  const threshold = opts.thresholdBytes ?? SESSION_ARGS_FILE_THRESHOLD_BYTES
  const totalBytes = opts.argv.reduce((n, a) => n + Buffer.byteLength(a) + 1, 0)
  if (totalBytes <= threshold) {
    return opts.argv
  }
  const kept: string[] = []
  const spilled: string[] = []
  for (let i = 0; i < opts.argv.length; i++) {
    const arg = opts.argv[i]!
    const eqIdx = arg.indexOf('=')
    const flagName = eqIdx > 0 ? arg.slice(0, eqIdx) : arg
    if (SPILLABLE_SESSION_FLAGS.has(flagName)) {
      if (eqIdx > 0) {
        spilled.push(arg)
      } else if (i + 1 < opts.argv.length) {
        spilled.push(arg, opts.argv[++i]!)
      } else {
        spilled.push(arg)
      }
    } else {
      kept.push(arg)
    }
  }
  if (spilled.length === 0) {
    return opts.argv
  }
  const filePath = join(opts.configDir, SESSION_ARGS_FILE_NAME)
  await writeFile(filePath, JSON.stringify({ version: 1, args: spilled }), {
    mode: 0o600,
  })
  opts.onDebug?.(
    `[runner:session] Spilled ${spilled.length} arg token(s) (${totalBytes} total argv bytes) to --session-args-file ${filePath}`,
  )
  return [...kept, '--session-args-file', filePath]
}

/**
 * Official 2.1.345 (#267) — expand `--session-args-file` in CLI argv before
 * Commander parses flags. Validates `--sdk-url` and `CLAUDE_CONFIG_DIR` are
 * present and that the file lives inside `CLAUDE_CONFIG_DIR` and is valid JSON.
 */
export function expandSessionArgsFileInArgv(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): { argv: string[]; error?: string } {
  let flagIdx = -1
  let flagValue: string | undefined
  let flagConsumesNext = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--session-args-file') {
      flagIdx = i
      flagValue = argv[i + 1]
      flagConsumesNext = true
      break
    }
    if (a.startsWith('--session-args-file=')) {
      flagIdx = i
      flagValue = a.slice('--session-args-file='.length)
      flagConsumesNext = false
      break
    }
  }
  if (flagIdx === -1) {
    return { argv }
  }
  if (!flagValue) {
    return {
      argv,
      error: formatSessionArgsFileError(
        'missing path after --session-args-file',
      ),
    }
  }
  const hasSdkUrl = argv.some(
    a => a === '--sdk-url' || a.startsWith('--sdk-url='),
  )
  if (!hasSdkUrl) {
    return {
      argv,
      error: formatSessionArgsFileError('--sdk-url was not passed'),
    }
  }
  const configDir = env.CLAUDE_CONFIG_DIR?.trim()
  if (!configDir) {
    return {
      argv,
      error: formatSessionArgsFileError('CLAUDE_CONFIG_DIR is not set'),
    }
  }
  const resolvedConfigDir = resolve(configDir)
  const resolvedFile = isAbsolute(flagValue)
    ? resolve(flagValue)
    : resolve(resolvedConfigDir, flagValue)
  if (
    resolvedFile !== resolvedConfigDir &&
    !resolvedFile.startsWith(resolvedConfigDir + sep)
  ) {
    return {
      argv,
      error: formatSessionArgsFileError(
        `${flagValue} is outside CLAUDE_CONFIG_DIR (${configDir})`,
      ),
    }
  }
  let raw: string
  try {
    raw = readFileSync(resolvedFile, 'utf8')
  } catch (err) {
    return {
      argv,
      error: formatSessionArgsFileError(
        `could not read ${resolvedFile}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return {
      argv,
      error: formatSessionArgsFileError(
        `invalid JSON in ${resolvedFile}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    }
  }
  const extraArgs = Array.isArray(parsed)
    ? parsed
    : parsed !== null &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { args?: unknown }).args)
      ? (parsed as { args: unknown[] }).args
      : null
  if (!extraArgs || !extraArgs.every(x => typeof x === 'string')) {
    return {
      argv,
      error: formatSessionArgsFileError(
        `${resolvedFile} must be a JSON array of strings or { args: string[] }`,
      ),
    }
  }
  const next = [
    ...argv.slice(0, flagIdx),
    ...extraArgs,
    ...argv.slice(flagIdx + (flagConsumesNext ? 2 : 1)),
  ]
  return { argv: next }
}

/**
 * Official 2.1.345 (#369) — wrapper `--system-prompt` / `--append-system-prompt`
 * text adds to the server's prompt, whereas `--system-prompt-file` /
 * `--append-system-prompt-file` replaces the server's prompt slot
 * (`@internal Replaces the custom system prompt (the --system-prompt / initialize systemPrompt slot)`).
 */
export function resolveRunnerSystemPromptSemantics(opts: {
  serverSystemPrompt?: string
  serverAppendSystemPrompt?: string
  wrapperSystemPrompt?: string
  wrapperAppendSystemPrompt?: string
  wrapperSystemPromptFileContent?: string
  wrapperAppendSystemPromptFileContent?: string
}): {
  systemPrompt?: string
  appendSystemPrompt?: string
  replacedServerSlot: boolean
} {
  const pushUnique = (parts: string[], val: string | undefined): void => {
    if (typeof val !== 'string' || val.trim().length === 0) return
    if (!parts.includes(val)) parts.push(val)
  }

  const replacedServerSlot =
    opts.wrapperSystemPromptFileContent !== undefined ||
    opts.wrapperAppendSystemPromptFileContent !== undefined
  if (opts.wrapperSystemPromptFileContent !== undefined) {
    if (opts.wrapperAppendSystemPromptFileContent !== undefined) {
      return {
        systemPrompt: opts.wrapperSystemPromptFileContent,
        appendSystemPrompt: opts.wrapperAppendSystemPromptFileContent,
        replacedServerSlot: true,
      }
    }
    const appendParts: string[] = []
    pushUnique(appendParts, opts.serverAppendSystemPrompt)
    pushUnique(appendParts, opts.wrapperAppendSystemPrompt)
    return {
      systemPrompt: opts.wrapperSystemPromptFileContent,
      appendSystemPrompt:
        appendParts.length > 0 ? appendParts.join('\n\n') : undefined,
      replacedServerSlot: true,
    }
  }
  if (opts.wrapperAppendSystemPromptFileContent !== undefined) {
    return {
      systemPrompt: opts.serverSystemPrompt,
      appendSystemPrompt: opts.wrapperAppendSystemPromptFileContent,
      replacedServerSlot: true,
    }
  }
  const appendParts: string[] = []
  pushUnique(appendParts, opts.serverAppendSystemPrompt)
  if (opts.wrapperSystemPrompt !== opts.serverSystemPrompt) {
    pushUnique(appendParts, opts.wrapperSystemPrompt)
  }
  if (opts.wrapperAppendSystemPrompt !== opts.serverSystemPrompt) {
    pushUnique(appendParts, opts.wrapperAppendSystemPrompt)
  }
  return {
    systemPrompt: opts.serverSystemPrompt,
    appendSystemPrompt:
      appendParts.length > 0 ? appendParts.join('\n\n') : undefined,
    replacedServerSlot,
  }
}

/**
 * Official 2.1.345 (#367) — on macOS and Linux, protect a self-hosted runner's
 * `--base-dir` from writes by other sandboxed sessions unless the sandboxed
 * session starts inside `--base-dir` or `--base-dir` is explicitly allowed in
 * user or managed settings.
 */
export function isRunnerBaseDirWriteProtected(opts: {
  targetPath: string
  runnerBaseDir: string | undefined
  sessionCwd: string
  allowedWriteRoots?: readonly string[]
  platform?: NodeJS.Platform
}): boolean {
  const plat = opts.platform ?? process.platform
  if (plat !== 'darwin' && plat !== 'linux') return false
  if (!opts.runnerBaseDir) return false
  const base = resolve(opts.runnerBaseDir)
  const target = resolve(opts.targetPath)
  const cwd = resolve(opts.sessionCwd)
  const isUnder = (p: string, dir: string): boolean =>
    p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep)
  if (!isUnder(target, base)) return false
  if (isUnder(cwd, base)) return false
  for (const allowed of opts.allowedWriteRoots ?? []) {
    if (isUnder(base, resolve(allowed)) || isUnder(target, resolve(allowed))) {
      return false
    }
  }
  return true
}

const MANAGED_CLOUD_PROVIDER_ENV_KEYS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'CLOUD_ML_REGION',
  'ANTHROPIC_FOUNDRY_RESOURCE',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_BASE_URL',
  'AWS_REGION',
  'AWS_PROFILE',
] as const

export type ManagedRunnerAuthSettings = {
  env?: Record<string, unknown> | null
  apiKeyHelper?: string | null
} | null

/**
 * Official 2.1.345 (#176) — extract cloud provider env vars and sign-in helper
 * settings from `managed-settings.json` so self-hosted runner child sessions
 * honor them (`CLAUDE_CODE_KEEP_LAUNCH_SIGN_IN=1`) instead of stripping them.
 */
export function buildManagedCloudProviderEnvOverlay(
  managedSettings: ManagedRunnerAuthSettings | undefined,
): Record<string, string> {
  if (!managedSettings) return {}
  const out: Record<string, string> = {}
  let hasProviderOrSignIn = false
  if (
    typeof managedSettings.apiKeyHelper === 'string' &&
    managedSettings.apiKeyHelper.trim() !== ''
  ) {
    hasProviderOrSignIn = true
  }
  const mEnv = managedSettings.env
  if (mEnv && typeof mEnv === 'object' && !Array.isArray(mEnv)) {
    for (const key of MANAGED_CLOUD_PROVIDER_ENV_KEYS) {
      const val = mEnv[key]
      if (
        typeof val === 'string' ||
        typeof val === 'number' ||
        typeof val === 'boolean'
      ) {
        const str = String(val).trim()
        if (str !== '') {
          out[key] = str
          if (
            key === 'CLAUDE_CODE_USE_BEDROCK' ||
            key === 'CLAUDE_CODE_USE_VERTEX' ||
            key === 'CLAUDE_CODE_USE_FOUNDRY' ||
            key === 'CLAUDE_CODE_USE_MANTLE' ||
            key === 'CLAUDE_CODE_USE_ANTHROPIC_AWS'
          ) {
            if (
              str === '1' ||
              str.toLowerCase() === 'true' ||
              str.toLowerCase() === 'yes'
            ) {
              hasProviderOrSignIn = true
            }
          }
        }
      }
    }
  }
  if (hasProviderOrSignIn) {
    out.CLAUDE_CODE_KEEP_LAUNCH_SIGN_IN = '1'
  }
  return out
}

/** densable `ojv` — flags blocked from server-supplied claude_code_args */
export const BLOCKED_CLAUDE_CODE_ARGS = new Set([
  'sdk-url',
  'resume',
  'print',
  'input-format',
  'output-format',
  'replay-user-messages',
  'debug-file',
  'mcp-config',
  // densable `_jw` — server cannot override CCR launcher --settings
  'settings',
])

/** densable `vfS` — allowed flag name shape for fff */
const FLAG_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/

/** densable `KPv` — operator tool prefix stripped from server tools arg */
export const SELF_HOSTED_RUNNER_TOOL_PREFIX = 'self_hosted_runner_'

/**
 * densable `yM` equivalent — expand CSV tool lists (densable tool-name normalizer).
 * SEA does not expose full yM body in this region; recovered usage is CSV split.
 */
export function expandToolNames(values: string[]): string[] {
  const out: string[] = []
  for (const v of values) {
    for (const part of v.split(',')) {
      const t = part.trim()
      if (t) out.push(t)
    }
  }
  return out
}

/** densable `kWl` */
export function isSelfHostedRunnerOperatorTool(name: string): boolean {
  return name.startsWith(SELF_HOSTED_RUNNER_TOOL_PREFIX)
}

/** densable `kvh` */
export function stripSelfHostedRunnerToolNames(toolsCsv: string): string {
  return expandToolNames([toolsCsv])
    .filter(t => !isSelfHostedRunnerOperatorTool(t))
    .join(',')
}

/** densable `AFi` — true if any server tools value is an operator tool */
export function serverToolsValueNamesSelfHostedRunnerTool(
  tools: unknown,
): boolean {
  if (tools === undefined) return false
  const t = typeof tools === 'string' ? tools : String(tools)
  return expandToolNames([t]).some(isSelfHostedRunnerOperatorTool)
}

/** densable `xWl` — sanitize claude_code_args.tools */
export function sanitizeServerClaudeCodeArgs(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const tools = args.tools
  if (tools === undefined) return args
  const r = typeof tools === 'string' ? tools : String(tools)
  if (!serverToolsValueNamesSelfHostedRunnerTool(r)) {
    return typeof tools === 'string' ? args : { ...args, tools: r }
  }
  return { ...args, tools: stripSelfHostedRunnerToolNames(r) }
}

/** densable `sIa` — push `--flag value` or `--flag=-value` */
export function pushClaudeFlag(
  argv: string[],
  flag: string,
  value: unknown,
): void {
  const n = String(value)
  if (n.length > 1 && n.startsWith('-')) {
    argv.push(`--${flag}=${n}`)
  } else {
    argv.push(`--${flag}`, n)
  }
}

/**
 * densable `fff` — merge server claude_code_args into argv.
 * Returns count of flags actually added.
 */
export function mergeClaudeCodeArgs(
  argv: string[],
  serverArgs: Record<string, unknown>,
  blocked: Set<string>,
  onSkip: (kind: string, name: string) => void,
): number {
  let added = 0
  for (const [key, val] of Object.entries(serverArgs)) {
    if (!FLAG_NAME_RE.test(key)) {
      onSkip('malformed', JSON.stringify(key))
      continue
    }
    if (blocked.has(key)) {
      onSkip('blocked', key)
      continue
    }
    if (val !== '') {
      pushClaudeFlag(argv, key, val)
      added++
    }
  }
  return added
}

/** densable `Njv` — sdk/resume URL for session child */
export function buildSessionSdkUrls(
  apiBaseUrl: string,
  sessionId: string,
): { sdkUrl: string; resumeUrl: string } {
  const local =
    apiBaseUrl.includes('localhost') || apiBaseUrl.includes('127.0.0.1')
  const host = apiBaseUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '')
  const url = `${local ? 'http' : 'https'}://${host}/v1/code/sessions/${sessionId}`
  return { sdkUrl: url, resumeUrl: url }
}

/** densable `tBh` — epoch fence token file path */
export function sessionIngressTokenPath(
  configDir: string,
  epoch: number,
): string {
  return join(configDir, `.session_ingress_token.e${epoch}`)
}

/** densable `UUi` — account email from session JWT `act.email` */
export function extractSessionActorEmail(token: string): string | null {
  const stripped = token.replace(/^sk-ant-[a-z]+-/, '')
  const parts = stripped.split('.')
  if (parts.length < 2) return null
  try {
    const b64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/')
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    const json = JSON.parse(Buffer.from(pad, 'base64').toString('utf8')) as {
      act?: { email?: unknown }
    }
    const email = json.act?.email
    return typeof email === 'string' ? email : null
  } catch {
    return null
  }
}

/**
 * densable `Onn` — remote session UUID from id ending `_01` + base58.
 * Returns undefined when not convertible (densable same).
 */
export function remoteSessionUuidFromId(sessionId: string): string | undefined {
  const t = sessionId.lastIndexOf('_')
  if (t < 0) return undefined
  const r = sessionId.slice(t + 1)
  if (!r.startsWith('01')) return undefined
  const payload = r.slice(2)
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
  if (payload.length !== 22) return undefined
  let n = 0n
  const base = 58n
  for (const ch of payload) {
    const o = alphabet.indexOf(ch)
    if (o < 0) return undefined
    n = n * base + BigInt(o)
  }
  const hex = n.toString(16).padStart(32, '0')
  if (hex.length !== 32) return undefined
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export type BuildSessionChildArgsOpts = {
  execArgs?: string[]
  apiBaseUrl: string
  sessionId: string
  debugFile: string
  mcpConfigPath?: string
  /** densable `launcherSettingsPath` / Pe → `--settings` */
  launcherSettingsPath?: string
  addDirs?: string[]
  /** Official 2.1.328 (#640 / #661) — optional `--append-system-prompt` (missing repos / resumed work check). */
  appendSystemPrompt?: string
  /** densable remote config `claude_code_args` object */
  claudeCodeArgs?: Record<string, unknown>
  onDebug?: (msg: string) => void
}

/**
 * densable `sjv` argv construction (without spawn).
 * Core flags + optional mcp/add-dir + sanitized server args.
 */
export function buildSessionChildArgs(
  opts: BuildSessionChildArgsOpts,
): string[] {
  const { sdkUrl, resumeUrl } = buildSessionSdkUrls(
    opts.apiBaseUrl,
    opts.sessionId,
  )
  const execArgs = opts.execArgs ?? []
  const argv: string[] = [
    ...execArgs,
    '--print',
    '--sdk-url',
    sdkUrl,
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--replay-user-messages',
    `--resume=${resumeUrl}`,
    '--debug-file',
    opts.debugFile,
  ]
  if (opts.mcpConfigPath) {
    argv.push('--mcp-config', opts.mcpConfigPath)
  }
  // densable sjv: if (y) J.push("--settings", y)
  if (opts.launcherSettingsPath) {
    argv.push('--settings', opts.launcherSettingsPath)
  }
  for (const dir of opts.addDirs ?? []) {
    argv.push('--add-dir', dir)
  }
  const rawArgs = opts.claudeCodeArgs ?? {}
  let serverArgs = sanitizeServerClaudeCodeArgs(rawArgs)
  if (
    serverToolsValueNamesSelfHostedRunnerTool(rawArgs.tools) &&
    opts.onDebug
  ) {
    opts.onDebug(
      '[runner:session] Stripped self-hosted-runner operator tool names from the server-supplied tools arg',
    )
    if (serverArgs.tools === '') {
      opts.onDebug(
        '[runner:warn] server-supplied tools arg contained ONLY self-hosted-runner operator tool names; dropping --tools and using the default pool',
      )
    }
  }
  // densable drops empty tools key after strip when only operator tools
  if (serverArgs.tools === '') {
    const { tools: _drop, ...rest } = serverArgs
    serverArgs = rest
  }

  // Official 2.1.328 `Fd` — merge runner appendSystemPrompt with server-supplied
  // `append-system-prompt` into a single `--append-system-prompt` arg.
  if (opts.appendSystemPrompt && opts.appendSystemPrompt.trim().length > 0) {
    const existing = serverArgs['append-system-prompt']
    const existingStr =
      typeof existing === 'string' && existing.length > 0 ? existing : undefined
    serverArgs = {
      ...serverArgs,
      'append-system-prompt': existingStr
        ? `${existingStr}\n\n${opts.appendSystemPrompt}`
        : opts.appendSystemPrompt,
    }
  }

  const added = mergeClaudeCodeArgs(
    argv,
    serverArgs,
    BLOCKED_CLAUDE_CODE_ARGS,
    (kind, name) => {
      opts.onDebug?.(
        `[runner:session] Skipping ${kind} claude_code_arg: ${name}`,
      )
    },
  )
  if (added > 0) {
    opts.onDebug?.(
      `[runner:session] Added ${added}/${Object.keys(rawArgs).length} claude_code_args`,
    )
  }
  return argv
}

export type BuildSessionChildEnvOpts = {
  sessionId: string
  sessionToken: string
  workerEpoch: number
  resumeInterruptedTurnMaxAgeMs?: number
  resumedTurnNotBefore?: number
  boundResumedTurn?: boolean
  configDir: string
  stageFileRoot: string
  apiBaseUrl: string
  /** remote config environment_variables */
  environmentVariables?: Record<string, string | undefined>
  inferenceAccessToken: string
  capacity?: number
  healthPort?: number
  clientPlatform?: string
  governedGitConfigPath?: string
  governedGitConfig?: boolean
  governedGhPathShim?: boolean
  agentProxyUrlFromEnv?: string
  mcpConfigPath?: string
  /** #1781: When false (`--trust-workspace false`), inject `CLAUDE_CODE_IGNORE_PERSISTED_TRUST: '1'`. */
  trustWorkspace?: boolean
  /** Official 2.1.345 (#367): runner `--base-dir` for sandbox parent-folder write protection. */
  baseDir?: string
  /** Official 2.1.345 (#176): managed-settings cloud provider & sign-in command preservation. */
  managedSettings?: ManagedRunnerAuthSettings
  /** Official 2.1.328 (#679): lifecycle phase controlling whether Anthropic-managed git env is active. */
  phase?: WrapperScriptPhase
  /** Official 2.1.345 (#369): server-provided system prompt (`--system-prompt` slot) passed into child env for runner semantics. */
  serverSystemPrompt?: string
  /** Official 2.1.345 (#369): server/runner-provided append prompt (`--append-system-prompt`) for deduplication against wrapper flags. */
  serverAppendSystemPrompt?: string
}

/**
 * Official 2.1.327 (#442): retry-watchdog environment variables that belong
 * to the self-hosted session's own CCR child and must not cause nested
 * `claude -p` subprocesses launched by scripts/hooks to wait out rate limits.
 */
export const SESSION_RETRY_ENV_KEYS = [
  'CLAUDE_CODE_RETRY_WATCHDOG',
  'CLAUDE_CODE_RETRY_WATCHDOG_SCOPE',
  'CLAUDE_CODE_MAX_RETRIES',
  'CLAUDE_CODE_OVERLOADED_RETRY_MAX_WAIT_MS',
] as const

/**
 * Official 2.1.327 (#442): strip the self-hosted session's retry-watchdog
 * env vars before spawning a nested `claude -p` subprocess from a script or
 * hook so the nested process does not inherit the session's wait-out-rate-limit
 * policy.
 */
export function stripSessionRetryEnvForChildSubprocess(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env }
  for (const key of SESSION_RETRY_ENV_KEYS) {
    delete next[key]
  }
  return next
}

/**
 * Official 2.1.327 (#442) — `ME()` predicate: true only when
 * `CLAUDE_CODE_RETRY_WATCHDOG` is truthy AND `CLAUDE_CODE_RETRY_WATCHDOG_SCOPE`
 * is not `'capacity'`. Nested subprocesses launched by tools/hooks have
 * `CLAUDE_CODE_RETRY_WATCHDOG` stripped by `subprocessEnv()`.
 */
export function isSessionRetryWatchdogActive(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.CLAUDE_CODE_RETRY_WATCHDOG
  const enabled = raw === '1' || raw === 'true'
  if (!enabled) return false
  if (env.CLAUDE_CODE_RETRY_WATCHDOG_SCOPE === 'capacity') return false
  return true
}

/**
 * densable `sjv` child env object (core keys).
 * Strips host pool secrets; sets BYOC remote markers.
 */
export function buildSessionChildEnv(
  opts: BuildSessionChildEnvOpts,
): NodeJS.ProcessEnv {
  const envVars = opts.environmentVariables ?? {}
  const email = extractSessionActorEmail(opts.sessionToken)
  const sessionOtelId = opts.sessionId.replace(/^cse_/, 'session_')
  const hostOtel =
    envVars.OTEL_RESOURCE_ATTRIBUTES ?? process.env.OTEL_RESOURCE_ATTRIBUTES
  const multiCapOtel =
    (opts.capacity ?? 1) > 1 &&
    opts.healthPort !== undefined &&
    opts.healthPort > 0 &&
    process.env.OTEL_METRICS_EXPORTER === 'prometheus'
      ? {
          OTEL_METRICS_EXPORTER: 'otlp',
          OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/json',
          OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `http://127.0.0.1:${opts.healthPort}/v1/metrics`,
          OTEL_EXPORTER_OTLP_METRICS_COMPRESSION: 'none',
          OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'cumulative',
          OTEL_RESOURCE_ATTRIBUTES:
            (hostOtel ? `${hostOtel},` : '') +
            `session.id=${sessionOtelId}` +
            (opts.clientPlatform
              ? `,client.platform=${opts.clientPlatform}`
              : ''),
        }
      : {}

  const managedGitActive = isAnthropicManagedGitActiveForPhase(
    opts.phase ?? 'session_claude_active',
  )
  const skipChildGitSetup = shouldSkipAgentProxyGitSetupInChildSession(envVars)
  const useGoverned =
    managedGitActive &&
    !skipChildGitSetup &&
    (Boolean(opts.governedGitConfig) || Boolean(opts.governedGhPathShim))

  const mergedBaseEnv = managedGitActive
    ? { ...process.env, ...envVars }
    : stripAnthropicManagedGitEnv({ ...process.env, ...envVars })
  const managedProviderOverlay = buildManagedCloudProviderEnvOverlay(
    opts.managedSettings,
  )

  const env: NodeJS.ProcessEnv = {
    ...mergedBaseEnv,
    CLAUDE_CODE_SESSION_ACCESS_TOKEN: opts.sessionToken,
    CLAUDE_SESSION_INGRESS_TOKEN_FILE: sessionIngressTokenPath(
      opts.configDir,
      opts.workerEpoch,
    ),
    CLAUDE_CODE_OAUTH_TOKEN: opts.inferenceAccessToken,
    CLAUDE_CODE_OAUTH_SCOPES:
      'user:inference user:ccr_inference user:file_upload',
    CLAUDE_CONFIG_DIR: opts.configDir,
    CLAUDE_STAGE_FILE_ROOT: opts.stageFileRoot,
    ANTHROPIC_MODEL: undefined,
    // densable 2.1.236 BYOC scrub clears both pin and session-start default
    ANTHROPIC_DEFAULT_MODEL: undefined,
    CLAUDE_CODE_ENVIRONMENT_KIND: 'byoc',
    CLAUDE_CODE_IGNORE_PERSISTED_TRUST:
      opts.trustWorkspace === false ? '1' : undefined,
    ...(opts.trustWorkspace === false
      ? { CLAUDE_CODE_DROP_UNTRUSTED_REPO_SETTINGS: '1' }
      : {}),
    ...(opts.baseDir
      ? {
          CLAUDE_CODE_RUNNER_BASE_DIR: opts.baseDir,
          ...(process.platform === 'darwin' || process.platform === 'linux'
            ? { CLAUDE_CODE_SANDBOX_LEAVE_PARENT_FOLDERS_ALONE: '1' }
            : {}),
        }
      : {}),
    CLAUDE_CODE_BYOC_ENABLE_DATADOG:
      process.env.CLAUDE_CODE_BYOC_ENABLE_DATADOG,
    DISABLE_TELEMETRY: process.env.DISABLE_TELEMETRY,
    DO_NOT_TRACK: process.env.DO_NOT_TRACK,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:
      process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,
    DISABLE_ERROR_REPORTING: process.env.DISABLE_ERROR_REPORTING,
    DISABLE_GROWTHBOOK: process.env.DISABLE_GROWTHBOOK,
    ...multiCapOtel,
    CLAUDE_CODE_OTEL_DIAG_STDERR: '1',
    CLAUDE_CODE_TEE_SDK_STDOUT: '1',
    CLAUDE_RUNNER_ACTIVITY_FD: '3',
    CLAUDE_CODE_REMOTE: 'true',
    ...(opts.mcpConfigPath
      ? { CLAUDE_CODE_REMOTE_MCP_CONFIG: opts.mcpConfigPath }
      : {}),
    CLAUDE_CODE_RETRY_WATCHDOG: '1',
    CLAUDE_CODE_MAX_RETRIES: '',
    CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: 'self_hosted',
    // Official 2.1.345 (#369): mark child as self-hosted runner so defaultAction
    // activates `resolveRunnerSystemPromptSemantics` and preserves server prompt semantics.
    CLAUDE_CODE_SELF_HOSTED_RUNNER: '1',
    ...(opts.serverSystemPrompt !== undefined
      ? { CLAUDE_CODE_RUNNER_SERVER_SYSTEM_PROMPT: opts.serverSystemPrompt }
      : {}),
    ...(opts.serverAppendSystemPrompt !== undefined
      ? {
          CLAUDE_CODE_RUNNER_SERVER_APPEND_SYSTEM_PROMPT:
            opts.serverAppendSystemPrompt,
        }
      : {}),
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_ENABLE_STREAM_WATCHDOG: '1',
    CLAUDE_RUNNER_CLAUDE_BIN: process.execPath,
    CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1',
    CLAUDE_CODE_REMOTE_SESSION_ID: opts.sessionId,
    // Official 2.1.328 (#680): set both CLAUDE_RUNNER_SESSION_UUID and
    // CLAUDE_CODE_REMOTE_SESSION_UUID for the session.
    ...(remoteSessionUuidFromId(opts.sessionId)
      ? {
          CLAUDE_RUNNER_SESSION_UUID: remoteSessionUuidFromId(opts.sessionId),
          CLAUDE_CODE_REMOTE_SESSION_UUID: remoteSessionUuidFromId(
            opts.sessionId,
          ),
        }
      : {}),
    CLAUDE_CODE_ACCOUNT_UUID: envVars.CLAUDE_CODE_ACCOUNT_UUID,
    CLAUDE_CODE_ORGANIZATION_UUID: envVars.CLAUDE_CODE_ORGANIZATION_UUID,
    CCR_SESSION_ACCOUNT_EMAIL: email ?? undefined,
    ANTHROPIC_BASE_URL: opts.apiBaseUrl,
    SESSION_INGRESS_URL: opts.apiBaseUrl,
    CLAUDE_RUNNER_API_BASE_URL: opts.apiBaseUrl,
    ...managedProviderOverlay,
    ...(opts.apiBaseUrl.includes('staging')
      ? { USE_STAGING_OAUTH: '1' }
      : { USE_STAGING_OAUTH: undefined }),
    CLAUDE_CODE_USE_CCR_V2: '1',
    ...(managedGitActive && !skipChildGitSetup
      ? {
          CLAUDE_CODE_AGENT_PROXY_GIT_CONFIG: opts.governedGitConfig
            ? '1'
            : undefined,
          CLAUDE_CODE_AGENT_PROXY_GH_SHIM: opts.governedGhPathShim
            ? '1'
            : undefined,
          ...(opts.governedGitConfig && opts.governedGitConfigPath
            ? { GIT_CONFIG_GLOBAL: opts.governedGitConfigPath }
            : {}),
          ...(useGoverned
            ? { CCR_AGENT_PROXY_ENABLED: '1' }
            : envVars.AGENT_PROXY_URL || opts.agentProxyUrlFromEnv
              ? {}
              : { CCR_AGENT_PROXY_ENABLED: undefined }),
        }
      : {}),
    SELF_HOSTED_RUNNER_POOL_SECRET: undefined,
    SELF_HOSTED_RUNNER_ENVIRONMENT_SECRET: undefined,
    ...sessionChildProxyEnvOverlay(),
    SELF_HOSTED_RUNNER_HOST_CONFIG_DIR: undefined,
    CLAUDE_CODE_EXIT_AFTER_STOP_DELAY: undefined,
    CCR_AUTO_MODE_APPLY: undefined,
    CCR_AUTO_MODE_ALLOW: undefined,
    CCR_AUTO_MODE_ENVIRONMENT: undefined,
    CCR_AUTO_MODE_SOFT_DENY: undefined,
    CLAUDE_CODE_WORKER_EPOCH: String(opts.workerEpoch),
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN: opts.workerEpoch > 1 ? '1' : undefined,
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: (() => {
      if (opts.workerEpoch <= 1) return undefined
      const boundCapMs = 3_600_000
      const notBeforeCapMs = 21_600_000
      const fromBound = opts.boundResumedTurn ? boundCapMs : Infinity
      const fromNotBefore =
        opts.resumedTurnNotBefore !== undefined
          ? Math.max(
              1,
              Math.min(Date.now() - opts.resumedTurnNotBefore, notBeforeCapMs),
            )
          : Infinity
      const explicit =
        opts.resumeInterruptedTurnMaxAgeMs !== undefined
          ? opts.resumeInterruptedTurnMaxAgeMs
          : Math.min(fromBound, fromNotBefore)
      if (Number.isFinite(explicit)) return String(explicit)
      const inherited =
        process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS
      return inherited !== undefined && inherited !== '' ? inherited : undefined
    })(),
    CLAUDE_CODE_PARKED_STOP_RETIRES:
      opts.workerEpoch > 1
        ? (process.env.CLAUDE_CODE_PARKED_STOP_RETIRES ?? '1')
        : undefined,
    CLAUDE_CODE_RESUME_TOLERATES_CONTEXT_APPENDS:
      opts.workerEpoch > 1
        ? (process.env.CLAUDE_CODE_RESUME_TOLERATES_CONTEXT_APPENDS ?? '1')
        : undefined,
    CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS:
      opts.workerEpoch > 1 &&
      process.env.CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS !== '0' &&
      process.env.CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS !== 'false'
        ? '1'
        : undefined,
    CLAUDE_CODE_RESUME_PROMPT:
      opts.workerEpoch > 1
        ? process.env.CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS !== '0' &&
          process.env.CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS !== 'false'
          ? 'Continue from where you left off. This session moved to a new runner; files you created earlier may no longer exist, so verify the working directory state before relying on prior edits. If the result of a tool call above starts with "[Tool call interrupted", the runner that ran it stopped or lost its connection before the call\'s result was recorded. The call may have had nothing to do with that, or it may have caused it, for example by using too much memory. Before you run it again, check what it did and whether it could have brought the runner down; if it could, do the work another way.'
          : 'Continue from where you left off. This session moved to a new runner; files you created earlier may no longer exist, so verify the working directory state before relying on prior edits.'
        : undefined,
  }
  for (const key of RUNNER_WRAPPER_REQUIRED_ENV_VARS) {
    if (env[key] === undefined && mergedBaseEnv[key] !== undefined) {
      env[key] = mergedBaseEnv[key]
    }
  }
  return env
}

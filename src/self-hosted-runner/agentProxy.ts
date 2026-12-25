/**
 * Official 2.1.353 (#260): `claude self-hosted-agent-proxy` (Linux) —
 * Claude Tag configuration support and self-hosted agent proxy management
 * for self-hosted environments.
 */
import { spawn } from 'node:child_process'
import { access, lstat, readFile } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { isAbsolute, resolve as pathResolve } from 'node:path'
import { isEnvTruthy } from '../utils/envUtils.js'

export const DEFAULT_AGENT_PROXY_KEY_FILE = '/etc/agent-proxy/agent-proxy-key'
export const DEFAULT_AGENT_PROXY_API_URL = 'https://api.anthropic.com'

export const ALLOWED_AGENT_PROXY_COMMANDS = [
  'run',
  'doctor',
  'download',
  'install',
  'version',
] as const

export type AgentProxySubcommand = (typeof ALLOWED_AGENT_PROXY_COMMANDS)[number]

export const ALLOWED_BLOCK_CLOUD_CALL_TYPES = new Set([
  'secrets',
  'credentials',
  'compute',
  'storage',
  'read-only',
  'all',
])

const CLAUDE_TAG_KEY_RE = /^[a-z][a-z0-9_-]{0,63}$/
const CLAUDE_TAG_VALUE_RE = /^[A-Za-z0-9._:@/-]{1,256}$/

export type ClaudeTagConfig = {
  tags: Record<string, string>
  environmentId?: string
  orgId?: string
  disableStrongTls: boolean
  blockDangerousCloudCalls: string[]
  sourcePath?: string
}

export type ParsedAgentProxyArgs = {
  command: AgentProxySubcommand | 'help'
  keyFile: string
  apiUrl: string
  healthAddr?: string
  hooksDir?: string
  logFile?: string
  tagConfigFile?: string
  inlineTags: Record<string, string>
  disableStrongTls: boolean
  blockDangerousCloudCalls: string[]
}

export type AgentProxyDoctorCheck = {
  name: string
  ok: boolean
  detail: string
}

export type AgentProxyDoctorReport = {
  ok: boolean
  platform: NodeJS.Platform
  checks: AgentProxyDoctorCheck[]
  tagConfig?: ClaudeTagConfig
}

export function formatAgentProxyHelp(): string {
  return `Usage: claude self-hosted-agent-proxy <command> [options]

Runs the self-hosted agent proxy at the version this Claude Code pins, as if
it came with Claude Code, on its own Linux machine or in a container.
Supports Claude Tag configurations on self-hosted environments.

Commands:
  run                   Run the self-hosted agent proxy
  doctor                Check Linux host permissions, key file, Claude Tag config and connectivity
  download              Download the pinned self-hosted agent proxy binary
  install               Install the pinned self-hosted agent proxy binary
  version               Print the pinned agent proxy version

Options:
  --key-file <path>     The agent proxy key (default: ${DEFAULT_AGENT_PROXY_KEY_FILE})
                        [env: SELF_HOSTED_AGENT_PROXY_KEY_FILE]
  --api-url <url>       The Anthropic API base URL (scheme and host only, no path)
                        [env: SELF_HOSTED_AGENT_PROXY_API_URL]
  --health-addr <addr>  Address for /healthz and /readyz
                        [env: SELF_HOSTED_AGENT_PROXY_HEALTH_ADDR]
  --hooks-dir <path>    Hooks directory (root-owned, non-writable by others)
                        [env: SELF_HOSTED_AGENT_PROXY_HOOKS_DIR]
  --log-file <path>     Log file path
                        [env: SELF_HOSTED_AGENT_PROXY_LOG_FILE]
  --tag-config <path>   Path to Claude Tag configuration file (JSON or agent-proxy.env)
                        [env: SELF_HOSTED_AGENT_PROXY_TAG_CONFIG]
  --tag <key=value>     Attach a Claude Tag key=value pair (repeatable)
  --help, -h            Show this help message

Environment:
  SELF_HOSTED_AGENT_PROXY_BLOCK_DANGEROUS_CLOUD_CALLS
      Comma-separated types of AWS and Google calls to refuse, best effort,
      when sessions make them as the proxy's own identity: secrets,
      credentials, compute, storage, read-only, or all (recommended).
  SELF_HOSTED_AGENT_PROXY_DISABLE_STRONG_TLS
      true if a server refuses or closes the proxy's TLS connections, or a
      firewall answers them with a 403.
`
}

/**
 * Validate `--api-url`: must be an http or https URL with scheme and host only
 * (no path, query, or hash).
 */
export function validateAgentProxyApiUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`--api-url must be an http or https URL (got: ${raw})`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`--api-url must be an http or https URL (got: ${raw})`)
  }
  if (
    (parsed.pathname !== '' && parsed.pathname !== '/') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error(
      `--api-url must be a scheme and a host, with no path (got: ${raw})`,
    )
  }
  return parsed.origin
}

/**
 * Parse and validate `SELF_HOSTED_AGENT_PROXY_BLOCK_DANGEROUS_CLOUD_CALLS`.
 */
export function parseBlockedCloudCallTypes(raw: string | undefined): string[] {
  if (!raw || raw.trim() === '') return []
  const items = raw
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
  for (const item of items) {
    if (!ALLOWED_BLOCK_CLOUD_CALL_TYPES.has(item)) {
      throw new Error(
        `SELF_HOSTED_AGENT_PROXY_BLOCK_DANGEROUS_CLOUD_CALLS: unknown type "${item}" (expected secrets, credentials, compute, storage, read-only, or all)`,
      )
    }
  }
  return Array.from(new Set(items))
}

/**
 * Parse a single Claude Tag `key=value` entry.
 */
export function parseClaudeTagPair(raw: string): [string, string] {
  const eq = raw.indexOf('=')
  if (eq <= 0 || eq === raw.length - 1) {
    throw new Error(
      `--tag requires <key>=<value> (got: ${JSON.stringify(raw)})`,
    )
  }
  const key = raw.slice(0, eq).trim()
  const value = raw.slice(eq + 1).trim()
  if (!CLAUDE_TAG_KEY_RE.test(key)) {
    throw new Error(
      `invalid Claude Tag key "${key}": must start with a lowercase letter and use only [a-z0-9_-]`,
    )
  }
  if (!CLAUDE_TAG_VALUE_RE.test(value)) {
    throw new Error(
      `invalid Claude Tag value for "${key}": must be 1..256 safe ASCII characters`,
    )
  }
  return [key, value]
}

/**
 * Parse CLI arguments for `claude self-hosted-agent-proxy <command> [options]`.
 */
export function parseAgentProxyArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedAgentProxyArgs {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    return {
      command: 'help',
      keyFile:
        env.SELF_HOSTED_AGENT_PROXY_KEY_FILE || DEFAULT_AGENT_PROXY_KEY_FILE,
      apiUrl: validateAgentProxyApiUrl(
        env.SELF_HOSTED_AGENT_PROXY_API_URL || DEFAULT_AGENT_PROXY_API_URL,
      ),
      healthAddr: env.SELF_HOSTED_AGENT_PROXY_HEALTH_ADDR || undefined,
      hooksDir: env.SELF_HOSTED_AGENT_PROXY_HOOKS_DIR || undefined,
      logFile: env.SELF_HOSTED_AGENT_PROXY_LOG_FILE || undefined,
      tagConfigFile: env.SELF_HOSTED_AGENT_PROXY_TAG_CONFIG || undefined,
      inlineTags: {},
      disableStrongTls: isEnvTruthy(
        env.SELF_HOSTED_AGENT_PROXY_DISABLE_STRONG_TLS,
      ),
      blockDangerousCloudCalls: parseBlockedCloudCallTypes(
        env.SELF_HOSTED_AGENT_PROXY_BLOCK_DANGEROUS_CLOUD_CALLS,
      ),
    }
  }

  const first = argv[0]!
  if (first.startsWith('-')) {
    throw new Error(
      `name a command: ${ALLOWED_AGENT_PROXY_COMMANDS.join(', ')}`,
    )
  }
  if (!(ALLOWED_AGENT_PROXY_COMMANDS as readonly string[]).includes(first)) {
    throw new Error(
      `unknown subcommand "${first}" (expected one of: ${ALLOWED_AGENT_PROXY_COMMANDS.join(', ')})`,
    )
  }

  const parsed: ParsedAgentProxyArgs = {
    command: first as AgentProxySubcommand,
    keyFile:
      env.SELF_HOSTED_AGENT_PROXY_KEY_FILE || DEFAULT_AGENT_PROXY_KEY_FILE,
    apiUrl: validateAgentProxyApiUrl(
      env.SELF_HOSTED_AGENT_PROXY_API_URL || DEFAULT_AGENT_PROXY_API_URL,
    ),
    healthAddr: env.SELF_HOSTED_AGENT_PROXY_HEALTH_ADDR || undefined,
    hooksDir: env.SELF_HOSTED_AGENT_PROXY_HOOKS_DIR || undefined,
    logFile: env.SELF_HOSTED_AGENT_PROXY_LOG_FILE || undefined,
    tagConfigFile: env.SELF_HOSTED_AGENT_PROXY_TAG_CONFIG || undefined,
    inlineTags: {},
    disableStrongTls: isEnvTruthy(
      env.SELF_HOSTED_AGENT_PROXY_DISABLE_STRONG_TLS,
    ),
    blockDangerousCloudCalls: parseBlockedCloudCallTypes(
      env.SELF_HOSTED_AGENT_PROXY_BLOCK_DANGEROUS_CLOUD_CALLS,
    ),
  }

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    const next = argv[i + 1]
    switch (arg) {
      case '--help':
      case '-h':
        parsed.command = 'help'
        return parsed
      case '--key-file':
        if (!next) throw new Error('--key-file needs a value')
        parsed.keyFile = next
        i++
        break
      case '--api-url':
        if (!next) throw new Error('--api-url needs a value')
        parsed.apiUrl = validateAgentProxyApiUrl(next)
        i++
        break
      case '--health-addr':
        if (!next) throw new Error('--health-addr needs a value')
        parsed.healthAddr = next
        i++
        break
      case '--hooks-dir':
        if (!next) throw new Error('--hooks-dir needs a value')
        parsed.hooksDir = next
        i++
        break
      case '--log-file':
        if (!next) throw new Error('--log-file needs a value')
        parsed.logFile = next
        i++
        break
      case '--tag-config':
        if (!next) throw new Error('--tag-config needs a value')
        parsed.tagConfigFile = next
        i++
        break
      case '--tag': {
        if (!next) throw new Error('--tag needs a value')
        const [k, v] = parseClaudeTagPair(next)
        parsed.inlineTags[k] = v
        i++
        break
      }
      default:
        throw new Error(`unknown flag ${arg}`)
    }
  }
  return parsed
}

/**
 * Security check for agent-proxy files/dirs (key file, hooks dir, tag config):
 * rejects relative paths, `/proc` paths, symlinks, and group/world-writable modes.
 */
export async function checkAgentProxyPathSafety(
  filePath: string,
  opts?: { expectDirectory?: boolean; label?: string },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const label = opts?.label ?? filePath
  if (!isAbsolute(filePath)) {
    return {
      ok: false,
      reason: `${label} is not an absolute path, so what it names depends on the current working directory`,
    }
  }
  const normalized = pathResolve(filePath)
  if (normalized === '/proc' || normalized.startsWith('/proc/')) {
    return {
      ok: false,
      reason: `${label} goes through /proc, so what it names depends on the process that opens it`,
    }
  }
  let st
  try {
    st = await lstat(normalized)
  } catch (err) {
    return {
      ok: false,
      reason: `${label} does not exist or cannot be inspected (${err instanceof Error ? err.message : String(err)})`,
    }
  }
  if (st.isSymbolicLink()) {
    return {
      ok: false,
      reason: `${label} is a link or not a ${opts?.expectDirectory ? 'directory' : 'file'}`,
    }
  }
  if (opts?.expectDirectory ? !st.isDirectory() : !st.isFile()) {
    return {
      ok: false,
      reason: `${label} is a link or not a ${opts?.expectDirectory ? 'directory' : 'file'}`,
    }
  }
  const mode = st.mode & 0o777
  if ((mode & 0o002) !== 0) {
    return {
      ok: false,
      reason: `${label} can be written by any account (mode 0${mode.toString(8)}; chmod o-w)`,
    }
  }
  if ((mode & 0o020) !== 0) {
    return {
      ok: false,
      reason: `${label} can be written by its group (mode 0${mode.toString(8)}; chmod g-w)`,
    }
  }
  return { ok: true }
}

/**
 * Parse Claude Tag configuration from a JSON file or `agent-proxy.env`
 * key=value file, merged with CLI `--tag` overrides.
 */
export async function loadClaudeTagConfig(opts: {
  tagConfigFile?: string
  inlineTags?: Record<string, string>
  disableStrongTls?: boolean
  blockDangerousCloudCalls?: string[]
  env?: NodeJS.ProcessEnv
}): Promise<ClaudeTagConfig> {
  const env = opts.env ?? process.env
  const tags: Record<string, string> = {}
  let environmentId: string | undefined
  let orgId: string | undefined
  let disableStrongTls =
    opts.disableStrongTls ??
    isEnvTruthy(env.SELF_HOSTED_AGENT_PROXY_DISABLE_STRONG_TLS)
  let blockDangerousCloudCalls =
    opts.blockDangerousCloudCalls ??
    parseBlockedCloudCallTypes(
      env.SELF_HOSTED_AGENT_PROXY_BLOCK_DANGEROUS_CLOUD_CALLS,
    )

  // Pick up any CLAUDE_TAG_* variables from environment
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith('CLAUDE_TAG_') || typeof v !== 'string' || !v.trim()) {
      continue
    }
    const tagKey = k.slice('CLAUDE_TAG_'.length).toLowerCase()
    const [validKey, validVal] = parseClaudeTagPair(`${tagKey}=${v.trim()}`)
    tags[validKey] = validVal
  }

  if (opts.tagConfigFile) {
    const pathSafety = await checkAgentProxyPathSafety(opts.tagConfigFile, {
      label: opts.tagConfigFile,
    })
    if (!pathSafety.ok) {
      throw new Error(pathSafety.reason)
    }
    const raw = await readFile(opts.tagConfigFile, 'utf8')
    const trimmed = raw.trim()
    if (trimmed.startsWith('{')) {
      const parsed: unknown = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(
          `Claude Tag config ${opts.tagConfigFile} must be a JSON object`,
        )
      }
      const obj = parsed as Record<string, unknown>
      if (typeof obj.environmentId === 'string' && obj.environmentId.trim()) {
        environmentId = obj.environmentId.trim()
      }
      if (typeof obj.orgId === 'string' && obj.orgId.trim()) {
        orgId = obj.orgId.trim()
      }
      if (typeof obj.disableStrongTls === 'boolean') {
        disableStrongTls = obj.disableStrongTls
      }
      if (Array.isArray(obj.blockDangerousCloudCalls)) {
        blockDangerousCloudCalls = parseBlockedCloudCallTypes(
          obj.blockDangerousCloudCalls
            .filter((x): x is string => typeof x === 'string')
            .join(','),
        )
      }
      if (obj.tags !== undefined) {
        if (
          obj.tags === null ||
          typeof obj.tags !== 'object' ||
          Array.isArray(obj.tags)
        ) {
          throw new Error(
            `Claude Tag config ${opts.tagConfigFile}: "tags" must be an object`,
          )
        }
        for (const [tk, tv] of Object.entries(
          obj.tags as Record<string, unknown>,
        )) {
          if (typeof tv !== 'string') {
            throw new Error(
              `Claude Tag config ${opts.tagConfigFile}: tag "${tk}" value must be a string`,
            )
          }
          const [validKey, validVal] = parseClaudeTagPair(`${tk}=${tv}`)
          tags[validKey] = validVal
        }
      }
    } else {
      // agent-proxy.env line-oriented format: KEY=VALUE
      for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        const eq = line.indexOf('=')
        if (eq <= 0) continue
        const k = line.slice(0, eq).trim()
        const v = line
          .slice(eq + 1)
          .trim()
          .replace(/^(['"])(.*)\1$/, '$2')
        if (k === 'SELF_HOSTED_AGENT_PROXY_DISABLE_STRONG_TLS') {
          disableStrongTls = isEnvTruthy(v)
        } else if (
          k === 'SELF_HOSTED_AGENT_PROXY_BLOCK_DANGEROUS_CLOUD_CALLS'
        ) {
          blockDangerousCloudCalls = parseBlockedCloudCallTypes(v)
        } else if (k === 'CLAUDE_ENVIRONMENT_ID') {
          environmentId = v
        } else if (k === 'CLAUDE_ORG_ID') {
          orgId = v
        } else if (k.startsWith('CLAUDE_TAG_')) {
          const tagKey = k.slice('CLAUDE_TAG_'.length).toLowerCase()
          const [validKey, validVal] = parseClaudeTagPair(`${tagKey}=${v}`)
          tags[validKey] = validVal
        }
      }
    }
  }

  for (const [k, v] of Object.entries(opts.inlineTags ?? {})) {
    tags[k] = v
  }

  return {
    tags,
    ...(environmentId ? { environmentId } : {}),
    ...(orgId ? { orgId } : {}),
    disableStrongTls,
    blockDangerousCloudCalls,
    ...(opts.tagConfigFile ? { sourcePath: opts.tagConfigFile } : {}),
  }
}

/**
 * Official 2.1.353 (#260): run `claude self-hosted-agent-proxy doctor` checks.
 */
export async function runAgentProxyDoctor(
  args: ParsedAgentProxyArgs,
  opts?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv },
): Promise<AgentProxyDoctorReport> {
  const platform = opts?.platform ?? process.platform
  const checks: AgentProxyDoctorCheck[] = []

  checks.push({
    name: 'platform',
    ok: platform === 'linux',
    detail:
      platform === 'linux'
        ? 'Linux host supported'
        : `claude self-hosted-agent-proxy is supported on Linux only (current platform: ${platform})`,
  })

  const keyCheck = await checkAgentProxyPathSafety(args.keyFile, {
    label: `key file (${args.keyFile})`,
  })
  checks.push({
    name: 'key_file',
    ok: keyCheck.ok,
    detail: keyCheck.ok ? `key file ok (${args.keyFile})` : keyCheck.reason,
  })

  if (args.hooksDir) {
    const hooksCheck = await checkAgentProxyPathSafety(args.hooksDir, {
      expectDirectory: true,
      label: `SELF_HOSTED_AGENT_PROXY_HOOKS_DIR (${args.hooksDir})`,
    })
    checks.push({
      name: 'hooks_dir',
      ok: hooksCheck.ok,
      detail: hooksCheck.ok
        ? `hooks dir ok (${args.hooksDir})`
        : hooksCheck.reason,
    })
  }

  let tagConfig: ClaudeTagConfig | undefined
  try {
    tagConfig = await loadClaudeTagConfig({
      tagConfigFile: args.tagConfigFile,
      inlineTags: args.inlineTags,
      disableStrongTls: args.disableStrongTls,
      blockDangerousCloudCalls: args.blockDangerousCloudCalls,
      env: opts?.env,
    })
    checks.push({
      name: 'claude_tag_config',
      ok: true,
      detail: `loaded ${Object.keys(tagConfig.tags).length} Claude Tag(s)`,
    })
  } catch (err) {
    checks.push({
      name: 'claude_tag_config',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    })
  }

  return {
    ok: checks.every(c => c.ok),
    platform,
    checks,
    ...(tagConfig ? { tagConfig } : {}),
  }
}

/**
 * CLI entrypoint for `claude self-hosted-agent-proxy`.
 */
export async function selfHostedAgentProxyCliMain(
  argv: string[],
  opts?: {
    platform?: NodeJS.Platform
    writeOut?: (s: string) => void
    writeErr?: (s: string) => void
    binaryPath?: string
  },
): Promise<number> {
  const out = opts?.writeOut ?? (s => process.stdout.write(s))
  const errOut = opts?.writeErr ?? (s => process.stderr.write(s))
  const platform = opts?.platform ?? process.platform

  let args: ParsedAgentProxyArgs
  try {
    args = parseAgentProxyArgs(argv)
  } catch (err) {
    errOut(
      `claude self-hosted-agent-proxy: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  if (args.command === 'help') {
    out(formatAgentProxyHelp())
    return 0
  }

  if (args.command === 'version') {
    const version =
      typeof MACRO !== 'undefined' && MACRO.VERSION ? MACRO.VERSION : '0.0.0'
    out(`self-hosted-agent-proxy (Claude Code ${version})\n`)
    return 0
  }

  if (platform !== 'linux') {
    errOut(
      `claude self-hosted-agent-proxy is only supported on Linux (current platform: ${platform}).\n`,
    )
    return 1
  }

  if (args.command === 'doctor') {
    const report = await runAgentProxyDoctor(args, { platform })
    for (const c of report.checks) {
      out(`[${c.ok ? 'OK' : 'FAIL'}] ${c.name}: ${c.detail}\n`)
    }
    return report.ok ? 0 : 1
  }

  const configuredBin =
    opts?.binaryPath ?? process.env.SELF_HOSTED_AGENT_PROXY_BIN

  if (args.command === 'run') {
    const report = await runAgentProxyDoctor(args, { platform })
    if (!report.ok) {
      for (const c of report.checks.filter(x => !x.ok)) {
        errOut(`claude self-hosted-agent-proxy: ${c.detail}\n`)
      }
      return 1
    }
    if (!configuredBin) {
      errOut(
        'claude self-hosted-agent-proxy run: standalone agent-proxy binary is not installed. Set SELF_HOSTED_AGENT_PROXY_BIN to the Linux self-hosted-agent-proxy executable path.\n',
      )
      return 1
    }
    try {
      await access(configuredBin, fsConstants.X_OK)
    } catch {
      errOut(
        `claude self-hosted-agent-proxy run: executable binary not found or not executable at ${configuredBin}.\n`,
      )
      return 1
    }
    return await new Promise<number>(resolveExit => {
      const child = spawn(configuredBin, argv, {
        stdio: 'inherit',
        windowsHide: true,
      })
      child.once('error', spawnErr => {
        errOut(
          `claude self-hosted-agent-proxy run: failed to launch ${configuredBin}: ${spawnErr.message}\n`,
        )
        resolveExit(1)
      })
      child.once('exit', code => {
        resolveExit(code ?? 1)
      })
    })
  }

  // `download` / `install`: fail closed rather than silently succeeding with exit 0
  errOut(
    `claude self-hosted-agent-proxy ${args.command}: standalone agent-proxy binary distribution is not bundled in this CLI build (api=${args.apiUrl}). Install the Linux release binary manually and set SELF_HOSTED_AGENT_PROXY_BIN.\n`,
  )
  return 1
}

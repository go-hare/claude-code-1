/**
 * densable 2.1.224 host config snapshot (Q2h / Z2h) + MCP entry filter (ejv).
 * Recovered from SEA `/tmp/shr-extract-224/host-*.js`.
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** densable `jUi` — 64 MiB host config snapshot cap */
export const HOST_CONFIG_MAX_BYTES = 67_108_864

/** densable `Qqv` — top-level names excluded from host config walk */
export const HOST_CONFIG_SKIP_NAMES = new Set([
  '.claude.json',
  '.claude.json.backup',
  '.credentials.json',
  'projects',
  'sessions',
  'todos',
  'shell-snapshots',
  'statsig',
  'file-history',
  'history.jsonl',
  'ide',
  'logs',
  'backups',
  '.session_ingress_token',
])

/** densable `Zqv` — allowed mcpServers type values */
export const MCP_SERVER_TYPES = new Set([
  'stdio',
  'sse',
  'http',
  'streamable-http',
  'ws',
  'sdk',
  'claudeai-proxy',
])

export type HostConfigFile = {
  buf: Buffer
  mode: number
}

export type HostConfigSnapshot = {
  sourceDir: string
  files: Map<string, HostConfigFile>
  mcpServers?: Record<string, unknown>
}

/**
 * densable top-level name filter from Q2h:
 * skip Qqv + `.claude(-…).json(.backup)?` + `.config.json*` + `.claude*.json.*`
 */
export function shouldIncludeHostConfigTopName(name: string): boolean {
  if (HOST_CONFIG_SKIP_NAMES.has(name)) return false
  if (/^\.claude(-[a-z-]+)?\.json(\.backup)?$/.test(name)) return false
  if (/^\.config\.json(\.|$)/.test(name)) return false
  if (/^\.claude(-[a-z-]+)?\.json\./.test(name)) return false
  return true
}

/**
 * densable `ejv` — return reason string if mcpServers entry is invalid; else undefined.
 */
export function mcpServerEntryProblem(entry: unknown): string | undefined {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return `a non-object value (${entry === null ? 'null' : Array.isArray(entry) ? 'array' : typeof entry})`
  }
  const e = entry as Record<string, unknown>
  const t = e.type
  if (t === undefined) {
    if ('url' in e && !('command' in e)) {
      return 'a "url" but no "type" (add "type": "http", "sse", or "ws")'
    }
    return undefined
  }
  if (typeof t !== 'string') return `a non-string type (${typeof t})`
  if (!MCP_SERVER_TYPES.has(t)) return `unsupported type "${t}"`
  return undefined
}

/**
 * densable `Z2h` — recursive walk into `files` map with size accounting.
 */
export async function walkHostConfigDir(
  rootDir: string,
  rel: string,
  files: Map<string, HostConfigFile>,
  bytes: { bytes: number },
  topFilter?: (name: string) => boolean,
): Promise<void> {
  const entries = await readdir(join(rootDir, rel), { withFileTypes: true })
  for (const ent of entries) {
    if (rel === '' && topFilter && !topFilter(ent.name)) continue
    const a = rel === '' ? ent.name : join(rel, ent.name)
    if (ent.isDirectory()) {
      await walkHostConfigDir(rootDir, a, files, bytes)
    } else if (ent.isFile()) {
      const full = join(rootDir, a)
      const st = await stat(full)
      bytes.bytes += st.size
      if (bytes.bytes > HOST_CONFIG_MAX_BYTES) {
        throw new Error(
          `host config exceeds ${HOST_CONFIG_MAX_BYTES} bytes at ${a} — reduce ~/.claude size or set SELF_HOSTED_RUNNER_HOST_CONFIG_DIR to a slimmer dir`,
        )
      }
      const buf = await readFile(full)
      bytes.bytes += buf.length - st.size
      if (bytes.bytes > HOST_CONFIG_MAX_BYTES) {
        throw new Error(
          `host config exceeds ${HOST_CONFIG_MAX_BYTES} bytes at ${a} — reduce ~/.claude size or set SELF_HOSTED_RUNNER_HOST_CONFIG_DIR to a slimmer dir`,
        )
      }
      files.set(a, { buf, mode: st.mode & 0o777 })
    }
  }
}

function isNotFound(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: string }).code === 'ENOENT'
  )
}

/**
 * Official 2.1.328 `ic` (#549) — modes accepted from host settings.json on a
 * self-hosted runner. Other valid permission modes (such as `bypassPermissions`
 * or `auto`) are ignored by self-hosted sessions, so warn at startup.
 */
export const SELF_HOSTED_ACCEPTED_HOST_DEFAULT_MODES = [
  'default',
  'acceptEdits',
  'plan',
  'dontAsk',
] as const

const ALL_KNOWN_PERMISSION_MODES = new Set([
  'default',
  'acceptEdits',
  'plan',
  'dontAsk',
  'bypassPermissions',
  'auto',
  'bubble',
])

/**
 * Official 2.1.328 `ic(snapshot)` (#549) — inspect host `settings.json` inside
 * a `HostConfigSnapshot` (or raw JSON string) and return a startup warning when
 * `permissions.defaultMode` is set to a mode that self-hosted sessions ignore.
 */
export function formatIgnoredHostDefaultModeWarning(
  snapshot: Pick<HostConfigSnapshot, 'sourceDir' | 'files'> | undefined,
): string | undefined {
  if (!snapshot) return undefined
  const settingsFile = snapshot.files.get('settings.json')
  if (!settingsFile) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(settingsFile.buf.toString('utf8'))
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined
  }
  const permissions = (parsed as { permissions?: unknown }).permissions
  if (
    !permissions ||
    typeof permissions !== 'object' ||
    Array.isArray(permissions)
  ) {
    return undefined
  }
  const rawMode = (permissions as { defaultMode?: unknown }).defaultMode
  if (typeof rawMode !== 'string' || !ALL_KNOWN_PERMISSION_MODES.has(rawMode)) {
    return undefined
  }
  if (
    (SELF_HOSTED_ACCEPTED_HOST_DEFAULT_MODES as readonly string[]).includes(
      rawMode,
    )
  ) {
    return undefined
  }
  const acceptedList = new Intl.ListFormat('en', {
    type: 'disjunction',
  }).format(SELF_HOSTED_ACCEPTED_HOST_DEFAULT_MODES.map(m => `"${m}"`))
  return `permissions.defaultMode "${rawMode}" in ${join(snapshot.sourceDir, 'settings.json')} is ignored: sessions on a self-hosted runner accept only ${acceptedList} from that file. To allow or deny tools without a prompt, list them under permissions.allow or permissions.deny, then restart the runner. See "Permissions and tool approval" in the self-hosted environments documentation.`
}

export type ManagedSettingsPostureInput = {
  permissions?: {
    defaultMode?: unknown
    disableAutoMode?: unknown
  } | null
  env?: Record<string, unknown> | null
} | null

export type RunnerHostPosture = {
  third_party_provider?: true
  host_default_mode?: 'plan' | 'acceptEdits'
  managed_disables_auto_mode?: true
}

const THIRD_PARTY_PROVIDER_ENV_KEYS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_USE_OPENAI',
  'CLAUDE_CODE_USE_GEMINI',
  'CLAUDE_CODE_USE_GROK',
] as const

function isTruthySettingEnvValue(value: unknown): boolean {
  if (value === true || value === 1) return true
  if (typeof value !== 'string') return false
  const v = value.trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}

function envUsesThirdPartyProvider(
  mergedEnv: Record<string, unknown>,
  procEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  const read = (key: string): string | undefined => {
    const val = mergedEnv[key]
    if (
      typeof val === 'string' ||
      typeof val === 'number' ||
      typeof val === 'boolean'
    ) {
      return String(val)
    }
    return undefined
  }
  if (procEnv.ANTHROPIC_UNIX_SOCKET) return true
  if (read('ANTHROPIC_UNIX_SOCKET')) return true
  for (const key of THIRD_PARTY_PROVIDER_ENV_KEYS) {
    if (isTruthySettingEnvValue(procEnv[key])) return true
    if (isTruthySettingEnvValue(read(key))) return true
  }
  if (
    typeof procEnv.ANTHROPIC_BEDROCK_BASE_URL === 'string' &&
    procEnv.ANTHROPIC_BEDROCK_BASE_URL.trim() !== ''
  ) {
    return true
  }
  const customBase = read('ANTHROPIC_BASE_URL') ?? procEnv.ANTHROPIC_BASE_URL
  if (
    typeof customBase === 'string' &&
    customBase.trim() !== '' &&
    !/^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(customBase.trim())
  ) {
    return true
  }
  return false
}

function parseSnapshotSettingsObject(
  snapshot: Pick<HostConfigSnapshot, 'files'> | undefined,
): Record<string, unknown> {
  if (!snapshot) return {}
  const settingsFile = snapshot.files.get('settings.json')
  if (!settingsFile) return {}
  try {
    const parsed: unknown = JSON.parse(settingsFile.buf.toString('utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // ignore malformed host settings.json
  }
  return {}
}

/**
 * Official 2.1.337 `jh(hostSnapshot, managedSettings)` (#400) — report host
 * posture to Anthropic's service on `/v1/code/sessions/:id/remote` when the
 * host requests another model provider, defaults to `plan` or `acceptEdits`,
 * or bans auto mode in managed settings.
 */
export function buildRunnerHostPosture(
  snapshot: Pick<HostConfigSnapshot, 'files'> | undefined,
  managedSettings: ManagedSettingsPostureInput = null,
  procEnv: NodeJS.ProcessEnv = process.env,
): RunnerHostPosture {
  const hostObj = parseSnapshotSettingsObject(snapshot)
  const hostPerms =
    hostObj.permissions &&
    typeof hostObj.permissions === 'object' &&
    !Array.isArray(hostObj.permissions)
      ? (hostObj.permissions as Record<string, unknown>)
      : undefined
  const hostEnv =
    hostObj.env &&
    typeof hostObj.env === 'object' &&
    !Array.isArray(hostObj.env)
      ? (hostObj.env as Record<string, unknown>)
      : undefined
  const managedEnv =
    managedSettings?.env &&
    typeof managedSettings.env === 'object' &&
    !Array.isArray(managedSettings.env)
      ? (managedSettings.env as Record<string, unknown>)
      : undefined

  const rawDefaultMode =
    managedSettings?.permissions?.defaultMode ?? hostPerms?.defaultMode
  const defaultMode =
    typeof rawDefaultMode === 'string' ? rawDefaultMode : undefined

  const mergedEnv: Record<string, unknown> = {
    ...(hostEnv ?? {}),
    ...(managedEnv ?? {}),
  }

  const posture: RunnerHostPosture = {}
  if (envUsesThirdPartyProvider(mergedEnv, procEnv)) {
    posture.third_party_provider = true
  }
  if (defaultMode === 'plan' || defaultMode === 'acceptEdits') {
    posture.host_default_mode = defaultMode
  }
  if (
    managedSettings !== null &&
    managedSettings !== undefined &&
    managedSettings.permissions?.disableAutoMode === 'disable'
  ) {
    posture.managed_disables_auto_mode = true
  }
  return posture
}

/**
 * densable `Q2h` — snapshot host ~/.claude (or SELF_HOSTED_RUNNER_HOST_CONFIG_DIR).
 * Returns undefined when empty / only invalid mcpServers.
 */
export async function snapshotHostConfig(
  onStatus: (msg: string) => void,
): Promise<HostConfigSnapshot | undefined> {
  const sourceDir =
    process.env.SELF_HOSTED_RUNNER_HOST_CONFIG_DIR ||
    process.env.CLAUDE_CONFIG_DIR ||
    join(homedir(), '.claude')
  const files = new Map<string, HostConfigFile>()
  const bytes = { bytes: 0 }
  try {
    await walkHostConfigDir(
      sourceDir,
      '',
      files,
      bytes,
      shouldIncludeHostConfigTopName,
    )
  } catch (err) {
    if (!isNotFound(err)) {
      onStatus(
        `[runner:startup] host config snapshot from ${sourceDir} failed (sessions will start with empty config): ${err}`,
      )
      return undefined
    }
  }

  let mcpServers: Record<string, unknown> | undefined
  try {
    // densable tries several config filenames; keep a practical subset
    const candidates = [
      '.config.json',
      '.claude.json',
      join(sourceDir, '.config.json'),
    ]
    let raw: string | undefined
    for (const c of candidates) {
      const path = c.startsWith('/') || c.includes('/') ? c : join(sourceDir, c)
      try {
        raw = await readFile(path, 'utf8')
        break
      } catch (err) {
        if (!isNotFound(err)) throw err
      }
    }
    if (raw) {
      const parsed = JSON.parse(raw) as { mcpServers?: unknown }
      if (
        parsed.mcpServers !== null &&
        typeof parsed.mcpServers === 'object' &&
        !Array.isArray(parsed.mcpServers) &&
        Object.keys(parsed.mcpServers as object).length > 0
      ) {
        mcpServers = { ...(parsed.mcpServers as Record<string, unknown>) }
      }
    }
  } catch {
    /* ignore parse errors — densable continues without mcpServers */
  }

  if (mcpServers) {
    for (const [name, entry] of Object.entries(mcpServers)) {
      const problem = mcpServerEntryProblem(entry)
      if (problem !== undefined) {
        onStatus(
          `[runner:warn] host mcpServers entry "${name}" has ${problem} — ignoring (the Claude child would drop it silently)`,
        )
        delete mcpServers[name]
      }
    }
    if (Object.keys(mcpServers).length === 0) mcpServers = undefined
  }

  if (files.size === 0 && !mcpServers) return undefined
  onStatus(
    `[runner:startup] host config snapshot: ${files.size} file(s), ${(bytes.bytes / 1024).toFixed(1)} KiB from ${sourceDir}${
      mcpServers ? `, ${Object.keys(mcpServers).length} mcpServer(s)` : ''
    }`,
  )
  return { sourceDir, files, mcpServers }
}

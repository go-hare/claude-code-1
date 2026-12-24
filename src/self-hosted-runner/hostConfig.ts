/**
 * densable 2.1.224 host config snapshot (Q2h / Z2h) + MCP entry filter (ejv).
 * Recovered from SEA `/tmp/shr-extract-224/host-*.js`.
 */
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'

/** densable `jUi` — 64 MiB host config snapshot cap */
export const HOST_CONFIG_MAX_BYTES = 67_108_864
/** Official 2.1.345 (#9) — 5-minute copy timeout for host config seeding */
export const HOST_CONFIG_SEED_TIMEOUT_MS = 300_000

export class HostConfigSeedTimeoutError extends Error {
  readonly sourceDir: string
  readonly timeoutMs: number
  constructor(sourceDir: string, timeoutMs: number, detail?: string) {
    super(
      `Host config copy from ${sourceDir} timed out after ${timeoutMs}ms${detail ? `: ${detail}` : ''}`,
    )
    this.name = 'HostConfigSeedTimeoutError'
    this.sourceDir = sourceDir
    this.timeoutMs = timeoutMs
  }
}

export class HostConfigSnapshotReadError extends Error {
  readonly sourcePath: string
  readonly code?: string
  constructor(sourcePath: string, cause: unknown) {
    const code =
      cause !== null &&
      typeof cause === 'object' &&
      'code' in cause &&
      typeof (cause as { code?: unknown }).code === 'string'
        ? (cause as { code: string }).code
        : undefined
    const permHint =
      code === 'EACCES' || code === 'EPERM'
        ? " — the runner may not read it: see the volume's defaultMode and fsGroup"
        : ''
    const msg = cause instanceof Error ? cause.message : String(cause)
    super(`Could not read host config at ${sourcePath}: ${msg}${permHint}`)
    this.name = 'HostConfigSnapshotReadError'
    this.sourcePath = sourcePath
    this.code = code
  }
}

export class HostConfigSnapshotTamperedError extends Error {
  readonly sourcePath: string
  constructor(sourcePath: string, reason: string) {
    super(`Host config snapshot tampered at ${sourcePath}: ${reason}`)
    this.name = 'HostConfigSnapshotTamperedError'
    this.sourcePath = sourcePath
  }
}

export class HostConfigSeedTargetError extends Error {
  readonly targetPath: string
  readonly code?: string
  constructor(targetPath: string, reason: string, code?: string) {
    super(`Host config seed target error at ${targetPath}: ${reason}`)
    this.name = 'HostConfigSeedTargetError'
    this.targetPath = targetPath
    this.code = code
  }
}

/**
 * Official 2.1.345 (#9) — startup/session warning when host config cannot be copied.
 */
export function formatHostConfigSeedFailureWarning(
  sourceDir: string,
  reason?: string,
): string {
  const detail = reason ? ` (${reason})` : ''
  return `Host config from ${sourceDir} could not be copied${detail}. Some of the runner operator's user-level settings, skills, plugins or MCP servers may be missing from this session. Operators: read the runner's log, and check free space and health of its --base-dir.`
}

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
  warnings?: string[]
}

/**
 * Official 2.1.345 (#67) — Kubernetes ConfigMap/Secret projected mounts create
 * `..data` and `..YYYY_MM_DD_...` internal projection directories alongside the
 * user-visible symlinks. Skip these internal entries while following user-facing
 * symlinks cleanly on read-only mounts.
 */
export function isKubernetesProjectionEntry(name: string): boolean {
  return name === '..data' || /^\.\.\d{4}_\d{2}_\d{2}_/.test(name)
}

function getErrnoCode(err: unknown): string | undefined {
  if (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
  ) {
    return (err as { code: string }).code
  }
  return undefined
}

function isHookScriptRelPath(rel: string): boolean {
  const normalized = rel.split(sep).join('/')
  if (!normalized.startsWith('hooks/')) return false
  const lower = normalized.toLowerCase()
  if (
    lower.endsWith('.json') ||
    lower.endsWith('.md') ||
    lower.endsWith('.txt') ||
    lower.endsWith('.yaml') ||
    lower.endsWith('.yml')
  ) {
    return false
  }
  return true
}

/**
 * densable top-level name filter from Q2h:
 * skip Qqv + `.claude(-…).json(.backup)?` + `.config.json*` + `.claude*.json.*`
 */
export function shouldIncludeHostConfigTopName(name: string): boolean {
  if (isKubernetesProjectionEntry(name)) return false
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

export type WalkHostConfigOpts = {
  warnings?: string[]
  visitedDirs?: Set<string>
  rootReal?: string
}

/**
 * densable `Z2h` + Official 2.1.345 (#9, #67, #68, #261) — recursive walk into
 * `files` map with size accounting, Kubernetes ConfigMap/Secret `..data` symlink
 * resolution on read-only mounts, permission/executable checks, and tamper guards.
 */
export async function walkHostConfigDir(
  rootDir: string,
  rel: string,
  files: Map<string, HostConfigFile>,
  bytes: { bytes: number },
  topFilter?: (name: string) => boolean,
  opts?: WalkHostConfigOpts,
): Promise<void> {
  const dirPath = join(rootDir, rel)
  const warnings = opts?.warnings
  const visitedDirs = opts?.visitedDirs ?? new Set<string>()
  let rootReal = opts?.rootReal
  if (rel === '' && rootReal === undefined) {
    try {
      rootReal = await realpath(rootDir)
      visitedDirs.add(rootReal)
    } catch (err) {
      if (isNotFound(err)) throw err
      throw new HostConfigSnapshotReadError(rootDir, err)
    }
  }

  let entries
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch (err) {
    if (isNotFound(err)) {
      if (rel === '') throw err
      return
    }
    const code = getErrnoCode(err)
    if (rel === '') {
      throw new HostConfigSnapshotReadError(dirPath, err)
    }
    if (code === 'EACCES' || code === 'EPERM') {
      warnings?.push(
        `[runner:warn] ${dirPath}: the runner may not read it: see the volume's defaultMode and fsGroup`,
      )
      return
    }
    throw new HostConfigSnapshotReadError(dirPath, err)
  }

  for (const ent of entries) {
    if (isKubernetesProjectionEntry(ent.name)) continue
    if (rel === '' && topFilter && !topFilter(ent.name)) continue
    const a = rel === '' ? ent.name : join(rel, ent.name)
    const full = join(rootDir, a)

    let isDir = ent.isDirectory()
    let isFile = ent.isFile()

    if (ent.isSymbolicLink()) {
      let targetSt
      try {
        targetSt = await stat(full)
      } catch (err) {
        const code = getErrnoCode(err)
        if (code === 'ENOENT' || code === 'ELOOP') {
          warnings?.push(
            `[runner:warn] host config symlink ${full} could not be resolved (${code}) — skipping`,
          )
          continue
        }
        if (code === 'EACCES' || code === 'EPERM') {
          warnings?.push(
            `[runner:warn] ${full}: the runner may not read it: see the volume's defaultMode and fsGroup`,
          )
          continue
        }
        throw new HostConfigSnapshotReadError(full, err)
      }
      isDir = targetSt.isDirectory()
      isFile = targetSt.isFile()
      if (isDir) {
        let resolvedDir: string
        try {
          resolvedDir = await realpath(full)
        } catch (err) {
          throw new HostConfigSnapshotReadError(full, err)
        }
        if (visitedDirs.has(resolvedDir)) {
          throw new HostConfigSnapshotTamperedError(
            full,
            `symlink loop detected pointing to ${resolvedDir}`,
          )
        }
        visitedDirs.add(resolvedDir)
      }
    }

    if (isDir) {
      await walkHostConfigDir(rootDir, a, files, bytes, undefined, {
        warnings,
        visitedDirs,
        rootReal,
      })
    } else if (isFile) {
      let st
      try {
        st = await stat(full)
      } catch (err) {
        const code = getErrnoCode(err)
        if (code === 'ENOENT') continue
        if (code === 'EACCES' || code === 'EPERM') {
          warnings?.push(
            `[runner:warn] ${full}: the runner may not read it: see the volume's defaultMode and fsGroup`,
          )
          continue
        }
        throw new HostConfigSnapshotReadError(full, err)
      }
      if (!st.isFile()) {
        throw new HostConfigSnapshotTamperedError(
          full,
          'entry changed to a non-regular file during snapshot',
        )
      }
      bytes.bytes += st.size
      if (bytes.bytes > HOST_CONFIG_MAX_BYTES) {
        throw new Error(
          `host config exceeds ${HOST_CONFIG_MAX_BYTES} bytes at ${a} — reduce ~/.claude size or set SELF_HOSTED_RUNNER_HOST_CONFIG_DIR to a slimmer dir`,
        )
      }
      let buf: Buffer
      try {
        buf = await readFile(full)
      } catch (err) {
        const code = getErrnoCode(err)
        if (code === 'EACCES' || code === 'EPERM') {
          bytes.bytes -= st.size
          warnings?.push(
            `[runner:warn] ${full}: the runner may not read it: see the volume's defaultMode and fsGroup`,
          )
          continue
        }
        throw new HostConfigSnapshotReadError(full, err)
      }
      // Verify entry wasn't swapped to a non-file/symlink-escape mid-read
      const postLstat = await lstat(full).catch(() => undefined)
      if (!postLstat || (!postLstat.isFile() && !postLstat.isSymbolicLink())) {
        throw new HostConfigSnapshotTamperedError(
          full,
          'entry type changed while reading host config snapshot',
        )
      }
      if (rootReal && postLstat.isSymbolicLink()) {
        // Ensure K8s ..data symlinks still resolve cleanly
        const targetReal = await realpath(full).catch(() => undefined)
        if (!targetReal) {
          throw new HostConfigSnapshotTamperedError(
            full,
            'symlink target vanished while reading host config snapshot',
          )
        }
        const relFromRoot = relative(rootReal, targetReal)
        if (
          relFromRoot.startsWith('..') &&
          !resolve(targetReal).startsWith(resolve(rootDir))
        ) {
          // Symlink points outside rootDir (allowed for user dotfiles, note if non-regular)
        }
      }
      bytes.bytes += buf.length - st.size
      if (bytes.bytes > HOST_CONFIG_MAX_BYTES) {
        throw new Error(
          `host config exceeds ${HOST_CONFIG_MAX_BYTES} bytes at ${a} — reduce ~/.claude size or set SELF_HOSTED_RUNNER_HOST_CONFIG_DIR to a slimmer dir`,
        )
      }
      const mode = st.mode & 0o777
      if (isHookScriptRelPath(a) && (mode & 0o111) === 0) {
        warnings?.push(
          `[runner:warn] host hook script "${full}" is not executable (chmod +x ${full}; for Kubernetes ConfigMap/Secret mounts set defaultMode: 0755)`,
        )
      }
      files.set(a, { buf, mode })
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
  const warnings: string[] = []
  try {
    await walkHostConfigDir(
      sourceDir,
      '',
      files,
      bytes,
      shouldIncludeHostConfigTopName,
      { warnings },
    )
  } catch (err) {
    if (!isNotFound(err)) {
      const reason = err instanceof Error ? err.message : String(err)
      onStatus(
        `[runner:startup] host config snapshot from ${sourceDir} failed (sessions will start with empty config): ${err}`,
      )
      onStatus(
        `[runner:warn] ${formatHostConfigSeedFailureWarning(sourceDir, reason)}`,
      )
      return undefined
    }
  }

  for (const w of warnings) {
    onStatus(w)
  }

  // Official 2.1.345 (#67) + Official 2.1.352 (#354): validate settings.json
  // read from a host or read-only Kubernetes ConfigMap/Secret mount, and warn
  // if `mcpServers` is placed in settings.json (it is ignored there).
  const settingsFile = files.get('settings.json')
  if (settingsFile) {
    try {
      const parsed: unknown = JSON.parse(settingsFile.buf.toString('utf8'))
      if (
        parsed === null ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed)
      ) {
        onStatus(
          `[runner:warn] ${join(sourceDir, 'settings.json')} is not a JSON object — review its settings, rules, hooks and env`,
        )
      } else {
        const obj = parsed as Record<string, unknown>
        if ('mcpServers' in obj && obj.mcpServers !== undefined) {
          onStatus(
            `[runner:warn] ${join(sourceDir, 'settings.json')} defines "mcpServers", which is ignored there — move host MCP servers to .claude.json or managed-mcp.json`,
          )
        }
      }
    } catch (parseErr) {
      onStatus(
        `[runner:warn] ${join(sourceDir, 'settings.json')} is not valid JSON (${parseErr instanceof Error ? parseErr.message : String(parseErr)}) — review its settings, rules, hooks and env`,
      )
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
  return {
    sourceDir,
    files,
    mcpServers,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

export type ManagedConfigValidationResult = {
  warnings: string[]
}

/**
 * Official 2.1.352 (#354): validate machine-level `managed-mcp.json` and
 * `managed-settings.json` on runner startup and emit `[runner:warn]` log lines
 * when either file is broken or invalid.
 */
export async function validateManagedConfigForRunner(
  onStatus: (msg: string) => void,
  opts?: {
    managedDir?: string
    managedMcpPath?: string
    managedSettingsPath?: string
  },
): Promise<ManagedConfigValidationResult> {
  const warnings: string[] = []
  const emit = (msg: string): void => {
    warnings.push(msg)
    onStatus(msg)
  }

  let managedDir = opts?.managedDir
  if (!managedDir) {
    try {
      const { getManagedFilePath } = await import(
        '../utils/settings/managedPath.js'
      )
      managedDir = getManagedFilePath()
    } catch {
      managedDir = undefined
    }
  }

  const managedMcpPath =
    opts?.managedMcpPath ??
    (managedDir ? join(managedDir, 'managed-mcp.json') : undefined)
  if (managedMcpPath) {
    let raw: string | undefined
    try {
      raw = await readFile(managedMcpPath, 'utf8')
    } catch (err) {
      if (!isNotFound(err)) {
        emit(
          `[runner:warn] broken managed-mcp.json at ${managedMcpPath}: could not read file (${err instanceof Error ? err.message : String(err)})`,
        )
      }
    }
    if (raw !== undefined) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (
          parsed === null ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed)
        ) {
          emit(
            `[runner:warn] broken managed-mcp.json at ${managedMcpPath}: expected a JSON object with an "mcpServers" map`,
          )
        } else {
          const mcpServers = (parsed as Record<string, unknown>).mcpServers
          if (
            mcpServers === undefined ||
            mcpServers === null ||
            typeof mcpServers !== 'object' ||
            Array.isArray(mcpServers)
          ) {
            emit(
              `[runner:warn] broken managed-mcp.json at ${managedMcpPath}: missing or invalid "mcpServers" object`,
            )
          } else {
            for (const [name, entry] of Object.entries(
              mcpServers as Record<string, unknown>,
            )) {
              const problem = mcpServerEntryProblem(entry)
              if (problem !== undefined) {
                emit(
                  `[runner:warn] broken managed-mcp.json at ${managedMcpPath}: server "${name}" has ${problem}`,
                )
              }
            }
          }
        }
      } catch (parseErr) {
        emit(
          `[runner:warn] broken managed-mcp.json at ${managedMcpPath}: invalid JSON (${parseErr instanceof Error ? parseErr.message : String(parseErr)})`,
        )
      }
    }
  }

  const managedSettingsPath =
    opts?.managedSettingsPath ??
    (managedDir ? join(managedDir, 'managed-settings.json') : undefined)
  if (managedSettingsPath) {
    let raw: string | undefined
    try {
      raw = await readFile(managedSettingsPath, 'utf8')
    } catch (err) {
      if (!isNotFound(err)) {
        emit(
          `[runner:warn] invalid managed settings at ${managedSettingsPath}: could not read file (${err instanceof Error ? err.message : String(err)})`,
        )
      }
    }
    if (raw !== undefined) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (
          parsed === null ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed)
        ) {
          emit(
            `[runner:warn] invalid managed settings at ${managedSettingsPath}: expected a JSON object`,
          )
        } else {
          const obj = parsed as Record<string, unknown>
          if (
            obj.env !== undefined &&
            (obj.env === null ||
              typeof obj.env !== 'object' ||
              Array.isArray(obj.env))
          ) {
            emit(
              `[runner:warn] invalid managed settings at ${managedSettingsPath}: "env" must be an object`,
            )
          }
          if (
            obj.permissions !== undefined &&
            (obj.permissions === null ||
              typeof obj.permissions !== 'object' ||
              Array.isArray(obj.permissions))
          ) {
            emit(
              `[runner:warn] invalid managed settings at ${managedSettingsPath}: "permissions" must be an object`,
            )
          }
          if (
            obj.fallbackModel !== undefined &&
            typeof obj.fallbackModel !== 'string' &&
            !(
              Array.isArray(obj.fallbackModel) &&
              obj.fallbackModel.every(v => typeof v === 'string')
            )
          ) {
            emit(
              `[runner:warn] invalid managed settings at ${managedSettingsPath}: "fallbackModel" must be a string or array of strings`,
            )
          }
        }
      } catch (parseErr) {
        emit(
          `[runner:warn] invalid managed settings at ${managedSettingsPath}: invalid JSON (${parseErr instanceof Error ? parseErr.message : String(parseErr)})`,
        )
      }
    }
  }

  return { warnings }
}

export type RunnerModelDefaultsAndFallback = {
  defaultOpusModel?: string
  defaultSonnetModel?: string
  fallbackModels: string[]
  /** Resolved fallback model to use when the session explicitly requests `requestedModel` and the gateway lacks it. */
  gatewayFallbackForRequestedModel?: string
}

/**
 * Normalize `fallbackModel` from runner settings (accepts string or string[]).
 */
export function normalizeRunnerFallbackModelSetting(raw: unknown): string[] {
  if (typeof raw === 'string') {
    return raw
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  }
  if (Array.isArray(raw)) {
    const out: string[] = []
    for (const item of raw) {
      if (typeof item === 'string') {
        for (const part of item.split(',')) {
          const trimmed = part.trim()
          if (trimmed) out.push(trimmed)
        }
      }
    }
    return out
  }
  return []
}

/**
 * Official 2.1.354 (#144 & #145): resolve `ANTHROPIC_DEFAULT_OPUS_MODEL` /
 * `ANTHROPIC_DEFAULT_SONNET_MODEL` defaults and `"fallbackModel"` (array or
 * string, e.g. `["claude-opus-5-5"]` or `"claude-opus-5-5"`) from runner
 * settings & env when a session explicitly requests `claude-opus-5-6` (or
 * `claude-sonnet-5-6`) and the gateway lacks it.
 */
export function resolveRunnerModelDefaultsAndFallback(opts: {
  hostSnapshot?: HostConfigSnapshot
  managedSettings?: {
    env?: Record<string, unknown> | null
    fallbackModel?: unknown
  } | null
  procEnv?: NodeJS.ProcessEnv
  requestedModel?: string
  gatewayLacksRequestedModel?: boolean
}): RunnerModelDefaultsAndFallback {
  const procEnv = opts.procEnv ?? process.env
  const hostSettings = parseSnapshotSettingsObject(opts.hostSnapshot)
  const hostEnv =
    hostSettings?.env &&
    typeof hostSettings.env === 'object' &&
    !Array.isArray(hostSettings.env)
      ? (hostSettings.env as Record<string, unknown>)
      : undefined
  const managedEnv =
    opts.managedSettings?.env &&
    typeof opts.managedSettings.env === 'object' &&
    !Array.isArray(opts.managedSettings.env)
      ? opts.managedSettings.env
      : undefined

  const readEnvStr = (key: string): string | undefined => {
    const fromManaged = managedEnv?.[key]
    if (typeof fromManaged === 'string' && fromManaged.trim() !== '') {
      return fromManaged.trim()
    }
    const fromHost = hostEnv?.[key]
    if (typeof fromHost === 'string' && fromHost.trim() !== '') {
      return fromHost.trim()
    }
    const fromProc = procEnv[key]
    if (typeof fromProc === 'string' && fromProc.trim() !== '') {
      return fromProc.trim()
    }
    return undefined
  }

  const defaultOpusModel = readEnvStr('ANTHROPIC_DEFAULT_OPUS_MODEL')
  const defaultSonnetModel = readEnvStr('ANTHROPIC_DEFAULT_SONNET_MODEL')

  const managedFb = normalizeRunnerFallbackModelSetting(
    opts.managedSettings?.fallbackModel,
  )
  const hostFb = normalizeRunnerFallbackModelSetting(
    hostSettings?.fallbackModel,
  )
  const fallbackModels = managedFb.length > 0 ? managedFb : hostFb

  let gatewayFallbackForRequestedModel: string | undefined
  if (opts.gatewayLacksRequestedModel && opts.requestedModel) {
    const reqLower = opts.requestedModel.trim().toLowerCase()
    const firstDistinctFallback = fallbackModels.find(
      m => m.toLowerCase() !== reqLower,
    )
    if (firstDistinctFallback) {
      gatewayFallbackForRequestedModel = firstDistinctFallback
    } else if (
      reqLower.includes('opus') &&
      defaultOpusModel &&
      defaultOpusModel.toLowerCase() !== reqLower
    ) {
      gatewayFallbackForRequestedModel = defaultOpusModel
    } else if (
      reqLower.includes('sonnet') &&
      defaultSonnetModel &&
      defaultSonnetModel.toLowerCase() !== reqLower
    ) {
      gatewayFallbackForRequestedModel = defaultSonnetModel
    }
  }

  return {
    ...(defaultOpusModel ? { defaultOpusModel } : {}),
    ...(defaultSonnetModel ? { defaultSonnetModel } : {}),
    fallbackModels,
    ...(gatewayFallbackForRequestedModel
      ? { gatewayFallbackForRequestedModel }
      : {}),
  }
}

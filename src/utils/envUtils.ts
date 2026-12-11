import { homedir } from 'os'
import { join } from 'path'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'

type HostMemoized<Args extends unknown[], Result> = ((
  ...args: Args
) => Result) & {
  cache: Map<unknown, Result>
}

function memoizePerHost<Args extends unknown[], Result, Key = Args[0]>(
  fn: (...args: Args) => Result,
  resolver?: (...args: Args) => Key,
): HostMemoized<Args, Result> {
  const slot = new HostSlot<{ cache: Map<unknown, Result> }>(() => ({
    cache: new Map<unknown, Result>(),
  }))
  const memoized = (...args: Args): Result => {
    const key = resolver ? resolver(...args) : args[0]
    const cache = slot.of(getBootstrapSessionHost()).cache
    if (cache.has(key)) {
      return cache.get(key) as Result
    }
    const result = fn(...args)
    cache.set(key, result)
    return result
  }
  Object.defineProperty(memoized, 'cache', {
    get: () => slot.of(getBootstrapSessionHost()).cache,
    set: (next: Map<unknown, Result>) => {
      slot.of(getBootstrapSessionHost()).cache = next
    },
    configurable: true,
    enumerable: true,
  })
  return memoized as unknown as HostMemoized<Args, Result>
}

// Memoized per SessionHost: 150+ callers, many on hot paths. Keyed off
// CLAUDE_CONFIG_DIR so tests that change the env var get a fresh value
// without explicit cache.clear, while concurrent hosts stay isolated.
export const getClaudeConfigHomeDir = memoizePerHost(
  (): string => {
    return (
      process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
    ).normalize('NFC')
  },
  () => process.env.CLAUDE_CONFIG_DIR,
)

export function getTeamsDir(): string {
  return join(getClaudeConfigHomeDir(), 'teams')
}

/**
 * Official 2.1.339 (#27): Expand leading `~` in path CLI flags written with `=`
 * syntax (e.g. `--settings=~/settings.json`, `--debug-file=~/debug.log`,
 * `--add-dir=~/proj`, `--plugin-dir=~/plug`, `--mcp-config=~/mcp.json`).
 */
const TILDE_EQUALS_PATH_FLAGS = [
  '--settings=',
  '--debug-file=',
  '--add-dir=',
  '--plugin-dir=',
  '--plugin-dir-no-mcp=',
  '--mcp-config=',
  '--system-prompt-file=',
  '--append-system-prompt-file=',
] as const

export function expandTildeInEqualsPathFlags(
  argv: string[],
  home: string = homedir(),
): string[] {
  let changed = false
  const next = argv.map(arg => {
    for (const prefix of TILDE_EQUALS_PATH_FLAGS) {
      if (arg.startsWith(prefix)) {
        const val = arg.slice(prefix.length)
        if (val === '~') {
          changed = true
          return `${prefix}${home}`
        }
        if (val.startsWith('~/') || val.startsWith('~\\')) {
          changed = true
          return `${prefix}${join(home, val.slice(2))}`
        }
      }
    }
    return arg
  })
  return changed ? next : argv
}

/**
 * Check if NODE_OPTIONS contains a specific flag.
 * Splits on whitespace and checks for exact match to avoid false positives.
 */
export function hasNodeOption(flag: string): boolean {
  const nodeOptions = process.env.NODE_OPTIONS
  if (!nodeOptions) {
    return false
  }
  return nodeOptions.split(/\s+/).includes(flag)
}

export function isEnvTruthy(envVar: string | boolean | undefined): boolean {
  if (!envVar) return false
  if (typeof envVar === 'boolean') return envVar
  const normalizedValue = envVar.toLowerCase().trim()
  return ['1', 'true', 'yes', 'on'].includes(normalizedValue)
}

export function isEnvDefinedFalsy(
  envVar: string | boolean | undefined,
): boolean {
  if (envVar === undefined) return false
  if (typeof envVar === 'boolean') return !envVar
  if (!envVar) return false
  const normalizedValue = envVar.toLowerCase().trim()
  return ['0', 'false', 'no', 'off'].includes(normalizedValue)
}

/**
 * Official 2.1.339 (#26): Parse a numeric environment variable string with
 * optional SI count multiplier (`k`/`K` = 1_000, `m`/`M` = 1_000_000,
 * `g`/`G` = 1_000_000_000) and digit separators (`64_000`, `1e6`).
 * Rejects trailing non-multiplier units such as durations (`60s`, `10ms`, `5h`)
 * instead of silently truncating them with `parseInt`.
 */
const NUMERIC_ENV_WITH_SI_RE =
  /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)([kmg])?$/i

const SI_MULTIPLIERS: Record<string, number> = {
  k: 1_000,
  m: 1_000_000,
  g: 1_000_000_000,
}

export function parseEnvNumberWithUnit(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined || raw === '') return undefined
  const cleaned = raw.trim().replace(/_/g, '')
  if (cleaned === '') return undefined
  const match = NUMERIC_ENV_WITH_SI_RE.exec(cleaned)
  if (!match) return undefined
  const base = Number(match[1])
  if (!Number.isFinite(base)) return undefined
  const suffix = match[2]?.toLowerCase()
  const multiplier = suffix ? (SI_MULTIPLIERS[suffix] ?? 1) : 1
  const scaled = base * multiplier
  if (!Number.isFinite(scaled)) return undefined
  return scaled
}

/**
 * densable 2.1.211 + 2.1.339 (#26) integer env parse — accepts scientific
 * notation, digit separators (`1e6`, `64_000`), and SI multipliers (`64k` ->
 * 64000), while ignoring durations like `60s`. Invalid/missing -> fallback.
 *
 * Prefer this over `parseInt` for timeouts, token budgets, and retry counts.
 */
export function parseEnvInt(raw: string | undefined, fallback: number): number {
  const n = parseEnvNumberWithUnit(raw)
  if (n === undefined) return fallback
  return Math.trunc(n)
}

/**
 * Positive-integer ms env (or any positive int). Invalid/missing -> undefined.
 * Supports SI multipliers (`64k` -> 64000) and rejects durations (`60s`).
 * Truncate first, then require t > 0 — so `1e-1` / `0.9` do not become 0.
 */
export function parsePositiveEnvInt(
  raw: string | undefined,
): number | undefined {
  const n = parseEnvNumberWithUnit(raw)
  if (n === undefined) return undefined
  const t = Math.trunc(n)
  if (t <= 0) return undefined
  return t
}

/**
 * --bare / CLAUDE_CODE_SIMPLE — skip hooks, LSP, plugin sync, skill dir-walk,
 * attribution, background prefetches, and ALL keychain/credential reads.
 * Auth is strictly ANTHROPIC_API_KEY env or apiKeyHelper from --settings.
 * Explicit CLI flags (--plugin-dir, --add-dir, --mcp-config) still honored.
 * ~30 gates across the codebase.
 *
 * Checks argv directly (in addition to the env var) because several gates
 * run before main.tsx's action handler sets CLAUDE_CODE_SIMPLE=1 from --bare
 * — notably startKeychainPrefetch() at main.tsx top-level.
 */
export function isBareMode(): boolean {
  // Official CLAUDE_CODE_SIMPLE densable (+ --bare argv).
  let simpleEnv = isEnvTruthy(process.env.CLAUDE_CODE_SIMPLE)
  try {
    const { isSimpleModeEnvEnabled } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./residualFinalEnvGates.js') as typeof import('./residualFinalEnvGates.js')
    simpleEnv = isSimpleModeEnvEnabled()
  } catch {
    // keep raw env fallback
  }
  // Gold Or `i("--bare")`: scan argv only before `--`.
  const cut = process.argv.indexOf('--')
  const flags = cut === -1 ? process.argv : process.argv.slice(0, cut)
  return simpleEnv || flags.includes('--bare')
}

/**
 * Parses an array of environment variable strings into a key-value object
 * @param envVars Array of strings in KEY=VALUE format
 * @returns Object with key-value pairs
 */
export function parseEnvVars(
  rawEnvArgs: string[] | undefined,
): Record<string, string> {
  const parsedEnv: Record<string, string> = {}

  // Parse individual env vars
  if (rawEnvArgs) {
    for (const envStr of rawEnvArgs) {
      const [key, ...valueParts] = envStr.split('=')
      if (!key || valueParts.length === 0) {
        throw new Error(
          `Invalid environment variable format: ${envStr}, environment variables should be added as: -e KEY1=value1 -e KEY2=value2`,
        )
      }
      parsedEnv[key] = valueParts.join('=')
    }
  }
  return parsedEnv
}

/**
 * densable 2.1.232 `x5g` / `C5g` — region token shape for URL-safe AWS/Vertex
 * env values. Rejects spaces, commas, slashes, empty, etc. so malformed env
 * cannot be interpolated into request hostnames.
 */
const CLOUD_REGION_SHAPE = /^[a-z]{2,}(?:-[a-z0-9]+){0,4}$/i

/**
 * densable `C5g` — truthy only when non-empty and matches region shape.
 */
export function isValidCloudRegion(value: string | undefined | null): boolean {
  return !!value && CLOUD_REGION_SHAPE.test(value)
}

/**
 * densable `NNe` — return the region string only when valid; else undefined
 * so callers fall back to the product default.
 */
export function sanitizeCloudRegion(
  value: string | undefined | null,
): string | undefined {
  if (!isValidCloudRegion(value)) return undefined
  return value as string
}

/**
 * densable `HSs`/`A5t` — AWS region with fallback to default.
 * Malformed `AWS_REGION` / `AWS_DEFAULT_REGION` fall through to `us-east-1`
 * instead of being used to build Bedrock URLs.
 */
export function getAWSRegion(env: NodeJS.ProcessEnv = process.env): string {
  return (
    sanitizeCloudRegion(env.AWS_REGION) ||
    sanitizeCloudRegion(env.AWS_DEFAULT_REGION) ||
    'us-east-1'
  )
}

/**
 * densable `Vgo` — default Vertex AI region.
 * Malformed `CLOUD_ML_REGION` falls back to `us-east5`.
 */
export function getDefaultVertexRegion(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return sanitizeCloudRegion(env.CLOUD_ML_REGION?.trim()) || 'us-east5'
}

/**
 * Check if bash commands should maintain project working directory (reset to original after each command)
 * @returns true if CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR is set to a truthy value
 */
export function shouldMaintainProjectWorkingDir(): boolean {
  return isEnvTruthy(process.env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR)
}

/**
 * Check if running on Homespace (ant-internal cloud environment)
 */
export function isRunningOnHomespace(): boolean {
  return (
    process.env.USER_TYPE === 'ant' &&
    isEnvTruthy(process.env.COO_RUNNING_ON_HOMESPACE)
  )
}

/**
 * Conservative check for whether Claude Code is running inside a protected
 * (privileged or ASL3+) COO namespace or cluster.
 *
 * Conservative means: when signals are ambiguous, assume protected. We would
 * rather over-report protected usage than miss it. Unprotected environments
 * are homespace, namespaces on the open allowlist, and no k8s/COO signals
 * at all (laptop/local dev).
 *
 * Used for telemetry to measure auto-mode usage in sensitive environments.
 */
export function isInProtectedNamespace(): boolean {
  // USER_TYPE is build-time --define'd; in external builds this block is
  // DCE'd so the require() and namespace allowlist never appear in the bundle.
  if (process.env.USER_TYPE === 'ant') {
    /* eslint-disable @typescript-eslint/no-require-imports */
    return (
      require('./protectedNamespace.js') as typeof import('./protectedNamespace.js')
    ).checkProtectedNamespace()
    /* eslint-enable @typescript-eslint/no-require-imports */
  }
  return false
}

// @[MODEL LAUNCH]: Add a Vertex region override env var for the new model.
/**
 * Model prefix → env var for Vertex region overrides.
 * Order matters: more specific prefixes must come before less specific ones
 * (e.g., 'claude-opus-4-1' before 'claude-opus-4').
 */
const VERTEX_REGION_OVERRIDES: ReadonlyArray<[string, string]> = [
  ['claude-3-5-sonnet', 'VERTEX_REGION_CLAUDE_3_5_SONNET'],
  ['claude-3-7-sonnet', 'VERTEX_REGION_CLAUDE_3_7_SONNET'],
  ['claude-sonnet-4-5', 'VERTEX_REGION_CLAUDE_4_5_SONNET'],
  ['claude-sonnet-4-6', 'VERTEX_REGION_CLAUDE_4_6_SONNET'],
  ['claude-sonnet-5-5', 'VERTEX_REGION_CLAUDE_5_5_SONNET'],
  ['claude-3-5-haiku', 'VERTEX_REGION_CLAUDE_3_5_HAIKU'],
  ['claude-fable-5-1', 'VERTEX_REGION_CLAUDE_FABLE_5_1'],
  ['claude-fable-5-2', 'VERTEX_REGION_CLAUDE_FABLE_5_2'],
  ['claude-haiku-4-5', 'VERTEX_REGION_CLAUDE_HAIKU_4_5'],
  ['claude-haiku-5-5', 'VERTEX_REGION_CLAUDE_HAIKU_5_5'],
  ['claude-opus-4-1', 'VERTEX_REGION_CLAUDE_4_1_OPUS'],
  ['claude-opus-4-5', 'VERTEX_REGION_CLAUDE_4_5_OPUS'],
  ['claude-opus-4-6', 'VERTEX_REGION_CLAUDE_4_6_OPUS'],
  ['claude-opus-4-7', 'VERTEX_REGION_CLAUDE_4_7_OPUS'],
  ['claude-opus-4-8', 'VERTEX_REGION_CLAUDE_4_8_OPUS'],
  ['claude-opus-5-5', 'VERTEX_REGION_CLAUDE_5_5_OPUS'],
  ['claude-sonnet-4', 'VERTEX_REGION_CLAUDE_4_0_SONNET'],
  ['claude-sonnet-5', 'VERTEX_REGION_CLAUDE_5_SONNET'],
  ['claude-fable-5', 'VERTEX_REGION_CLAUDE_FABLE_5'],
  ['claude-opus-4', 'VERTEX_REGION_CLAUDE_4_0_OPUS'],
  ['claude-opus-5', 'VERTEX_REGION_CLAUDE_5_OPUS'],
]

/**
 * densable `oVe` — Vertex AI region for a specific model.
 * Model-specific override env is NNe-sanitized; malformed falls back to Vgo.
 */
export function getVertexRegionForModel(
  model: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (model) {
    const match = VERTEX_REGION_OVERRIDES.find(([prefix]) =>
      model.startsWith(prefix),
    )
    if (match) {
      return (
        sanitizeCloudRegion(env[match[1]]?.trim()) ||
        getDefaultVertexRegion(env)
      )
    }
  }
  return getDefaultVertexRegion(env)
}

const DAEMON_INJECTED_FORCE_COLOR = '3'

/**
 * #383 SEA `oC`: Resolve an env var key case-insensitively on Windows, exact on POSIX.
 */
export function findEnvKey(
  env: Record<string, string | undefined>,
  name: string,
): string {
  if (process.platform !== 'win32' || Object.hasOwn(env, name)) {
    return name
  }
  const upper = name.toUpperCase()
  return Object.keys(env).find(k => k.toUpperCase() === upper) ?? name
}

/**
 * #383 SEA `J6o`: True when running in a background daemon worker that injected FORCE_COLOR=3.
 */
export function isDaemonInjectedForceColor(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env.CLAUDE_BG_BACKEND === 'daemon' &&
    env.FORCE_COLOR === DAEMON_INJECTED_FORCE_COLOR
  )
}

/**
 * #383 SEA `Q6o`: True when FORCE_COLOR=3 was injected by the background daemon
 * and NOT explicitly configured in settings.env for child processes.
 */
export function shouldStripDaemonForceColor(
  settingsEnvForChildren: Record<string, string | undefined> = {},
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isDaemonInjectedForceColor(env)) {
    return false
  }
  return !Object.hasOwn(
    settingsEnvForChildren,
    findEnvKey(settingsEnvForChildren, 'FORCE_COLOR'),
  )
}

/**
 * #383 SEA: Strip daemon-injected FORCE_COLOR from child process env when
 * shouldStripDaemonForceColor() is true.
 */
export function stripDaemonForceColorFromEnv(
  targetEnv: Record<string, string | undefined>,
  settingsEnvForChildren: Record<string, string | undefined> = {},
  processEnv: NodeJS.ProcessEnv = process.env,
): void {
  if (shouldStripDaemonForceColor(settingsEnvForChildren, processEnv)) {
    delete targetEnv[findEnvKey(targetEnv, 'FORCE_COLOR')]
  }
}

/** Official 2.1.336 (#138 `En = 600000`, `KGt` in `chunk-qbbhftzv.js@62086`). */
export const DEFAULT_BASH_BACKGROUND_TIMEOUT_MS = 600_000
export const MAX_BASH_BACKGROUND_TIMEOUT_MS = 1_800_000

/**
 * Official 2.1.336 (#138): parse `BASH_DEFAULT_BACKGROUND_TIMEOUT_MS` for
 * Agent SDK and cloud/non-interactive sessions, bounded by max background
 * timeout and leaving foreground `BASH_DEFAULT_TIMEOUT_MS` untouched.
 */
export function getBashDefaultBackgroundTimeoutMs(opts?: {
  env?: NodeJS.ProcessEnv
  defaultMs?: number
  maxMs?: number
}): number {
  const env = opts?.env ?? process.env
  const defaultMs = opts?.defaultMs ?? DEFAULT_BASH_BACKGROUND_TIMEOUT_MS
  const maxMs = opts?.maxMs ?? MAX_BASH_BACKGROUND_TIMEOUT_MS
  const raw = env.BASH_DEFAULT_BACKGROUND_TIMEOUT_MS?.trim()
  if (!raw) {
    return Math.min(defaultMs, maxMs)
  }
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== raw) {
    return Math.min(defaultMs, maxMs)
  }
  return Math.min(parsed, maxMs)
}

/**
 * Shared marketplace types, path/key builders, trust/policy guards,
 * redaction helpers, and CLI formatting utilities.
 */

import { getCwd } from '../../cwd.js'
import { logForDebugging } from '../../debug.js'
import { getClaudeConfigHomeDir } from '../../envUtils.js'
import {
  errorMessage,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../../errors.js'
import { getPlatform } from '../../platform.js'
import { isValidStoragePathSegment } from '../../sessionNameJobSidecar.js'
import { collectMarketplaceHeadersHelperAdvisories } from '../marketplaceHeadersHelper.js'
import { getPluginsDirectory, getPluginSeedDirs } from '../pluginDirectories.js'
import {
  ALLOWED_OFFICIAL_MARKETPLACE_NAMES,
  isLocalMarketplaceSource,
  type KnownMarketplace,
  type KnownMarketplacesFile,
  type MarketplaceSource,
  type PluginMarketplace,
  validateOfficialNameSource,
} from '../schemas.js'
import { basename, isAbsolute, join, relative, resolve, sep } from 'path'

/**
 * Safe own-property lookup on KnownMarketplacesConfig so names like
 * `constructor` or `toString` never resolve to `Object.prototype` members.
 */
export function getOwnMarketplaceEntry(
  config: KnownMarketplacesConfig | undefined,
  name: string,
): KnownMarketplace | undefined {
  if (!config || !Object.hasOwn(config, name)) {
    return undefined
  }
  return config[name]
}

const PLUGIN_ID_HALF_RE = /^[A-Za-z0-9][-A-Za-z0-9._]*$/

/**
 * #367 (SEA `d6`): refuse adding a marketplace whose name cannot form the
 * `@marketplace` half of a `plugin@marketplace` id unless already registered.
 */
export function assertMarketplaceNameCanRecordPluginIds(
  name: string,
  existingConfig?: KnownMarketplacesConfig,
): void {
  if (PLUGIN_ID_HALF_RE.test(name)) return
  const lower = name.toLowerCase()
  const hasExisting =
    existingConfig !== undefined &&
    (Object.hasOwn(existingConfig, name) ||
      Object.keys(existingConfig).some(k => k.toLowerCase() === lower))
  if (hasExisting) return
  throw new Error(
    `Cannot add marketplace "${name.slice(0, 64)}": Claude Code cannot install plugins from a marketplace with this name. Each part of a plugin id (plugin@marketplace) may use only the letters a-z and A-Z, digits, ".", "_" and "-", and must start with a letter or digit. The name is set by "name" in the marketplace's marketplace.json; ask its maintainer to change it.`,
  )
}

/**
 * Refuse adding a marketplace whose name is an inherited `Object.prototype`
 * property (e.g. `constructor`, `prototype`, `toString`) unless already present.
 */
export function assertMarketplaceNameNotInheritedObjectMember(
  name: string,
  existingConfig?: KnownMarketplacesConfig,
): void {
  if (
    Object.hasOwn(Object.prototype, name) &&
    (!existingConfig || !Object.hasOwn(existingConfig, name))
  ) {
    throw new Error(
      `Cannot add marketplace "${name.slice(0, 64)}": Claude Code reserves this name and cannot register a marketplace under it. The name is set by "name" in the marketplace's marketplace.json; ask its maintainer to change it.`,
    )
  }
}

/**
 * densable 2.1.238 — log non-fatal headersHelper authoring advisories after a
 * successful marketplace schema parse (parse itself stays hard-fail only on
 * real schema errors; advisories must not reject the marketplace).
 */
export function logMarketplaceHeadersHelperAdvisories(
  marketplace: PluginMarketplace,
  label: string,
): void {
  for (const advisory of collectMarketplaceHeadersHelperAdvisories(
    marketplace,
  )) {
    logForDebugging(`${label}: ${advisory.path}: ${advisory.message}`, {
      level: 'warn',
    })
  }
}

/**
 * Result of loading and caching a marketplace
 */
export type LoadedPluginMarketplace = {
  marketplace: PluginMarketplace
  cachePath: string
}

/**
 * Get the path to the known marketplaces configuration file
 * Using a function instead of a constant allows proper mocking in tests
 */
export function getKnownMarketplacesFile(): string {
  return join(getPluginsDirectory(), 'known_marketplaces.json')
}

/** densable `lh` / `XFe` — `XX("marketplaces", Fs())`. */
export function knownMarketplacesRegistryKey(
  pluginsDir: string = getPluginsDirectory(),
): { namespace: 'pluginRegistry'; file: 'marketplaces' } | null {
  // Official `Xr(n)`: plugins dir must be `{configHome}/plugins`.
  if (pluginsDir !== join(getClaudeConfigHomeDir(), 'plugins')) {
    return null
  }
  return { namespace: 'pluginRegistry', file: 'marketplaces' }
}

export type KnownMarketplacesStorageV5 = {
  read: (reqs: unknown[]) => Promise<
    | {
        ok: true
        value: { items: Array<{ found: boolean; value?: Uint8Array }> }
      }
    | { ok: false; error: unknown }
  >
  write?: (
    key: unknown,
    value: string | Uint8Array,
    opts?: { publishDiscipline?: string; mode?: number },
  ) => Promise<{ ok: true } | { ok: false; error: unknown }>
  scopeKind?: (
    scope: unknown,
  ) => Promise<
    { ok: true; value: { kind: string } } | { ok: false; error: unknown }
  >
  statMeta?: (
    key: unknown,
  ) => Promise<{ ok: true } | { ok: false; error: unknown }>
  hostFiles?: {
    readText: (
      path: unknown,
    ) => Promise<
      | { ok: true; value: { found: false } | { found: true; value: string } }
      | { ok: false; error: unknown }
    >
  }
  delete?: (
    key: unknown,
  ) => Promise<{ ok: true } | { ok: false; error: unknown }>
}

export function asKnownMarketplacesStorage(
  value: unknown,
): KnownMarketplacesStorageV5 | undefined {
  if (value === undefined || value === null || typeof value !== 'object') {
    return undefined
  }
  const rec = value as Record<string, unknown>
  if (typeof rec.read !== 'function') {
    return undefined
  }
  return value as KnownMarketplacesStorageV5
}

/**
 * Get the path to the marketplaces cache directory
 * Using a function instead of a constant allows proper mocking in tests
 */
export function getMarketplacesCacheDir(): string {
  return join(getPluginsDirectory(), 'marketplaces')
}

/**
 * Configuration for known marketplaces
 */
export type KnownMarketplacesConfig = KnownMarketplacesFile

/**
 * Declared marketplace entry (intent layer).
 *
 * Structurally compatible with settings `extraKnownMarketplaces` entries, but
 * adds `sourceIsFallback` for implicit built-in declarations. This is NOT a
 * settings-schema field — it's only ever set in code (never parsed from JSON).
 */
export type DeclaredMarketplace = {
  source: MarketplaceSource
  installLocation?: string
  autoUpdate?: boolean
  /**
   * Presence suffices. When set, diffMarketplaces treats an already-materialized
   * entry as upToDate regardless of source shape — never reports sourceChanged.
   *
   * Used for the implicit official-marketplace declaration: we want "clone from
   * GitHub if missing", not "replace with GitHub if present under a different
   * source". Without this, a seed dir that registers the official marketplace
   * under e.g. an internal-mirror source would be stomped by a GitHub re-clone.
   */
  sourceIsFallback?: boolean
}

/**
 * If installLocation points into a configured seed directory, return that seed
 * directory. Seed-managed entries are admin-controlled — users can't
 * remove/refresh/modify them (they'd be overwritten by registerSeedMarketplaces
 * on next startup). Returning the specific seed lets error messages name it.
 */
export function seedDirFor(installLocation: string): string | undefined {
  return getPluginSeedDirs().find(
    d => installLocation === d || installLocation.startsWith(d + sep),
  )
}

/**
 * densable `zS` (`Ok`) — official/seed installLocation.
 * `zp` = resolve, `Zv` = getPluginSeedDirs, `W0t` = sep.
 * Returns the matching seed dir, else undefined (falsy → $Y keeps checking source).
 */
export function isOfficialMarketplaceInstallLocation(
  installLocation: string,
): string | undefined {
  const resolved = resolve(installLocation)
  return getPluginSeedDirs().find(dir => {
    const seed = resolve(dir)
    return resolved === seed || resolved.startsWith(seed + sep)
  })
}

/** densable `$Y` / `rme` — reserved official names only; zS seed entries pass. */
export function reservedMarketplaceLoadRefusal(
  name: string,
  entry: { installLocation?: string; source?: unknown },
): string | null {
  if (!ALLOWED_OFFICIAL_MARKETPLACE_NAMES.has(name.toLowerCase())) {
    return null
  }
  if (
    typeof entry.installLocation === 'string' &&
    isOfficialMarketplaceInstallLocation(entry.installLocation)
  ) {
    return null
  }
  const source = entry.source
  if (typeof source !== 'object' || source === null) {
    return `The name '${name}' is reserved for official Anthropic marketplaces and its registered source is malformed.`
  }
  return validateOfficialNameSource(
    name,
    source as { source: string; repo?: string; url?: string },
  )
}

/** densable `y0n` — reserved-name rme is a throw, not a cache-only warn. */
export function throwIfReservedMarketplaceUntrusted(
  name: string,
  entry: { installLocation?: string; source?: unknown },
): void {
  const reason = reservedMarketplaceLoadRefusal(name, entry)
  if (reason) {
    throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
      `Marketplace "${name}" is registered from an untrusted source: ${reason} To fix it, remove the marketplace and re-add it from the official source.`,
      'Reserved marketplace name registered from untrusted source',
    )
  }
}

/** densable `Bm` / `r0n` — identifier-shaped marketplace name. */
export function isMarketplaceCliRef(arg: string): boolean {
  return /^\w[\w.@-]*$/.test(arg)
}

/** densable `JT` / `ur` — `claude <cmd> <arg> [extra]`, null when arg is not a ref. */
export function formatMarketplaceCliCommand(
  command: string,
  arg: string,
  extra?: string,
): string | null {
  if (!isMarketplaceCliRef(arg)) return null
  return `claude ${command} ${arg}${extra ? ` ${extra}` : ''}`
}

/** densable `kB` — V5 telemetryCode is a recoverable disk-stat errno. */
export function isMarketplaceStorageErrno(code: unknown): boolean {
  return code === 'ELOOP' || code === 'ENXIO' || code === 'EISDIR'
}

export function storageTelemetryCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'telemetryCode' in error) {
    const code = (error as { telemetryCode?: unknown }).telemetryCode
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

export function isCommandSourceRefused(error: unknown): boolean {
  return error instanceof Error && error.name === 'PluginCommandSourceError'
}

/** densable `qFe` / `ie`. */
export function formatSettingsSourceLabel(source: string): string {
  switch (source) {
    case 'policySettings':
      return 'managed'
    case 'userSettings':
      return 'user'
    case 'projectSettings':
      return 'project'
    case 'localSettings':
      return 'local'
    case 'flagSettings':
      return 'flag'
    default:
      return source
  }
}

/** densable `U` inverse of `qFe` — CLI `--scope` → settings source. */
export function settingsSourceFromMarketplaceScope(
  scope: string | undefined,
): 'userSettings' | 'projectSettings' | 'localSettings' | undefined {
  if (scope === 'user') return 'userSettings'
  if (scope === 'project') return 'projectSettings'
  if (scope === 'local') return 'localSettings'
  return undefined
}

export type MarketplaceCatalogHint =
  | { kind: 'hostFolder'; space: 'system' | 'workspace' }
  | { kind: 'key'; key: Record<string, unknown> }

/** densable `WFe` / `ch`. */
export function marketplaceCacheFormKey(
  name: string,
  form: 'manifest' | 'catalog',
): Record<string, unknown> | null {
  if (getPluginsDirectory() !== join(getClaudeConfigHomeDir(), 'plugins')) {
    return null
  }
  if (!isValidStoragePathSegment(name)) {
    return null
  }
  return { namespace: 'marketplaceCache', marketplace: name, form }
}

/** densable `ol` + `J8`/`ph`. */
export function marketplaceJsonTreeKey(
  marketplaceJsonPath: string,
): Record<string, unknown> | null {
  const pluginsDir = getPluginsDirectory()
  if (pluginsDir !== join(getClaudeConfigHomeDir(), 'plugins')) {
    return null
  }
  const marketplacesDir = join(pluginsDir, 'marketplaces')
  const rel = relative(marketplacesDir, marketplaceJsonPath)
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    return null
  }
  const parts = rel.split(sep)
  if (join(marketplacesDir, ...parts) !== marketplaceJsonPath) {
    return null
  }
  if (parts.length < 2 || !parts.every(isValidStoragePathSegment)) {
    return null
  }
  return {
    namespace: 'marketplaceCache',
    marketplace: parts[0],
    relPath: parts.slice(1),
  }
}

/** densable `Xfe` — settings/url marketplaceCache key only. */
export function marketplaceUrlOrSettingsCacheKey(
  name: string,
  source: MarketplaceSource | undefined,
  installLocation: string,
): Record<string, unknown> | null {
  if (installLocation !== join(getMarketplacesCacheDir(), name)) {
    return null
  }
  const form =
    source?.source === 'settings'
      ? 'manifest'
      : source?.source === 'url'
        ? 'catalog'
        : null
  return form === null ? null : marketplaceCacheFormKey(name, form)
}

/** densable `DSt` / `Xfe` / `sBo`. */
export function marketplaceCatalogHint(
  name: string,
  source: MarketplaceSource | undefined,
  installLocation: string,
): MarketplaceCatalogHint | null {
  if (isOfficialMarketplaceInstallLocation(installLocation)) {
    return { kind: 'hostFolder', space: 'system' }
  }
  if (source !== undefined && isLocalMarketplaceSource(source)) {
    return { kind: 'hostFolder', space: 'workspace' }
  }
  if (installLocation !== join(getMarketplacesCacheDir(), name)) {
    return null
  }
  if (source?.source === 'settings') {
    const key = marketplaceCacheFormKey(name, 'manifest')
    return key === null ? null : { kind: 'key', key }
  }
  if (source?.source === 'url') {
    const key = marketplaceCacheFormKey(name, 'catalog')
    return key === null ? null : { kind: 'key', key }
  }
  if (source?.source === 'github' || source?.source === 'git') {
    const key = marketplaceJsonTreeKey(
      join(installLocation, '.claude-plugin', 'marketplace.json'),
    )
    if (key !== null && key.marketplace === name) {
      return { kind: 'key', key }
    }
  }
  return null
}

/** densable `YUo` / `mSt`. */
export function marketplaceHostFilePath(
  space: 'system' | 'workspace',
  filePath: string,
): { space: 'system' | 'workspace'; path: string } {
  if (space === 'workspace') {
    if (isAbsolute(filePath)) {
      return { space: 'workspace', path: filePath }
    }
    return {
      space: 'workspace',
      path:
        getPlatform() === 'windows'
          ? resolve(filePath)
          : getCwd() + sep + filePath,
    }
  }
  return { space: 'system', path: resolve(filePath) }
}

export function marketplaceCatalogMissing(): Error {
  return Object.assign(new Error('ENOENT: marketplace catalog not cached'), {
    code: 'ENOENT',
  })
}

/**
 * Progress callback for marketplace operations.
 *
 * This callback is invoked at various stages during marketplace operations
 * (downloading, git operations, validation, etc.) to provide user feedback.
 *
 * IMPORTANT: Implementations should handle errors internally and not throw exceptions.
 * If a callback throws, it will be caught and logged but won't abort the operation.
 *
 * @param message - Human-readable progress message to display to the user
 */
export type MarketplaceProgressCallback = (message: string) => void

/**
 * Safely invoke a progress callback, catching and logging any errors.
 * Prevents callback errors from aborting marketplace operations.
 *
 * @param onProgress - The progress callback to invoke
 * @param message - Progress message to pass to the callback
 */
export function safeCallProgress(
  onProgress: MarketplaceProgressCallback | undefined,
  message: string,
): void {
  if (!onProgress) return
  try {
    onProgress(message)
  } catch (callbackError) {
    logForDebugging(`Progress callback error: ${errorMessage(callbackError)}`, {
      level: 'warn',
    })
  }
}

/**
 * Redact header values for safe logging
 *
 * @param headers - Headers to redact
 * @returns Headers with values replaced by '***REDACTED***'
 */
export function redactHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([key]) => [key, '***REDACTED***']),
  )
}

/**
 * Redact userinfo (username:password) in a URL to avoid logging credentials.
 *
 * Marketplace URLs may embed credentials (e.g. GitHub PATs in
 * `https://user:token@github.com/org/repo`). Debug logs and progress output
 * are written to disk and may be included in bug reports, so credentials must
 * be redacted before logging.
 *
 * Redacts all credentials from http(s) URLs:
 *   https://user:token@github.com/repo → https://***:***@github.com/repo
 *   https://:token@github.com/repo     → https://:***@github.com/repo
 *   https://token@github.com/repo      → https://***@github.com/repo
 *
 * Both username and password are redacted unconditionally on http(s) because
 * it is impossible to distinguish `placeholder:secret` (e.g. x-access-token:ghp_...)
 * from `secret:placeholder` (e.g. ghp_...:x-oauth-basic) by parsing alone.
 * Non-http(s) schemes (ssh://git@...) and non-URL inputs (`owner/repo` shorthand)
 * pass through unchanged.
 */
export function redactUrlCredentials(urlString: string): string {
  try {
    const parsed = new URL(urlString)
    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:'
    if (isHttp && (parsed.username || parsed.password)) {
      if (parsed.username) parsed.username = '***'
      if (parsed.password) parsed.password = '***'
      return parsed.toString()
    }
  } catch {
    // Not a valid URL — safe as-is
  }
  return urlString
}

/**
 * Generate a cache path for a marketplace source
 */
export function getCachePathForSource(source: MarketplaceSource): string {
  const tempName = (
    source.source === 'github'
      ? source.repo.replaceAll('/', '-')
      : source.source === 'npm'
        ? source.package.replace('@', '').replaceAll('/', '-')
        : source.source === 'file'
          ? basename(source.path).replace('.json', '')
          : source.source === 'directory'
            ? basename(source.path)
            : 'temp_' + Date.now()
  ).replace(/[^a-zA-Z0-9\-_]/g, '-')
  return tempName === '' ? 'temp_' + Date.now() : tempName
}

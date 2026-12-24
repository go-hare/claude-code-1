import type { McpbManifestAny as McpbManifest } from '@anthropic-ai/mcpb'
import axios from 'axios'
import { createHash } from 'crypto'
import {
  chmod,
  lstat,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'fs/promises'
import { dirname, join, resolve, sep } from 'path'
import type { McpServerConfig } from '../../services/mcp/types.js'
import { logForDebugging } from '../debug.js'
import { parseAndValidateManifestFromBytes } from '../dxt/helpers.js'
import { parseZipModes, unzipFile } from '../dxt/zip.js'
import { errorMessage, getErrnoCode, isENOENT, toError } from '../errors.js'
import { getFsImplementation } from '../fsOperations.js'
import { logError } from '../log.js'
import { getSecureStorage } from '../secureStorage/index.js'
import {
  getSettingsForSource,
  persistSettingsForSource,
} from '../settings/settings.js'
import { jsonParse, jsonStringify } from '../slowOperations.js'
import { getSystemDirectories } from '../systemDirectories.js'
import {
  classifyFetchError,
  getPluginDownloadProxyOptions,
  logPluginFetch,
} from './fetchTelemetry.js'
import {
  createSsrfGuardedLookup,
  isBlockedHostnameOrIp,
} from '../hooks/ssrfGuard.js'
import { getPluginsDirectory } from './pluginDirectories.js'
import { validatePathWithinBase } from './pathGuard.js'
import {
  loadPluginConfigFromAllowedSources,
  pluginConfigIdAliases,
} from './pluginConfigSources.js'

/** DXT / MCPB `user_config` 中单字段的 JSON Schema 式描述（校验见 `validateUserConfig`）。 */
export type McpbUserConfigurationOption = {
  type: 'string' | 'number' | 'boolean' | 'file' | 'directory' // 控件/校验类型
  required?: boolean // 是否必填
  title?: string // 表单标签（缺省用 key）
  description?: string // 帮助说明
  sensitive?: boolean // true 时写入安全存储而非明文 settings
  multiple?: boolean // string 类型时是否允许多值（数组）
  /** densable Ao/zs — string+options → select. */
  options?: string[]
  /** densable Ao initial buffer prefers default when in options. */
  default?: string | number | boolean | string[]
  min?: number // 数值下限
  max?: number // 数值上限
}

/**
 * User configuration values for MCPB
 */
export type UserConfigValues = Record<
  string,
  string | number | boolean | string[]
>

/**
 * User configuration schema from DXT manifest
 */
export type UserConfigSchema = Record<string, McpbUserConfigurationOption>

/**
 * Result of loading an MCPB file (success case)
 */
export type McpbLoadResult = {
  manifest: McpbManifest
  mcpConfig: McpServerConfig
  extractedPath: string
  contentHash: string
}

/**
 * Result when MCPB needs user configuration
 */
export type McpbNeedsConfigResult = {
  status: 'needs-config'
  manifest: McpbManifest
  extractedPath: string
  contentHash: string
  configSchema: UserConfigSchema
  existingConfig: UserConfigValues
  validationErrors: string[]
}

/**
 * Metadata stored for each cached MCPB
 */
export type McpbCacheMetadata = {
  source: string
  contentHash: string
  extractedPath: string
  cachedAt: string
  lastChecked: string
  /** Official 2.1.326 #329: plugins currently referencing this cached bundle. */
  pluginIds?: string[]
}

/**
 * Progress callback for download and extraction operations
 */
export type ProgressCallback = (status: string) => void

/**
 * Check if a source string is an MCPB file reference
 */
export function isMcpbSource(source: string): boolean {
  return source.endsWith('.mcpb') || source.endsWith('.dxt')
}

/**
 * Check if a source is a URL
 */
function isUrl(source: string): boolean {
  return source.startsWith('http://') || source.startsWith('https://')
}

/**
 * Generate content hash for an MCPB file
 */
function generateContentHash(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex').substring(0, 16)
}

/**
 * Official 2.1.325 #2360: unpack plugin MCP bundles (`.mcpb`, `.dxt`) under
 * the plugins cache directory (`<pluginsDir>/mcpb-cache/<hash>`) instead of
 * `<pluginPath>/.mcpb-cache`, so read-only plugin folders load cleanly.
 */
export function getMcpbCacheRootDir(): string {
  return join(getPluginsDirectory(), 'mcpb-cache')
}

export function getMcpbCacheDir(pluginPath: string): string {
  const pluginHash = createHash('sha256')
    .update(pluginPath)
    .digest('hex')
    .substring(0, 16)
  return join(getMcpbCacheRootDir(), pluginHash)
}

/**
 * Get metadata file path for cached MCPB
 */
function getMetadataPath(cacheDir: string, source: string): string {
  const sourceHash = createHash('md5')
    .update(source)
    .digest('hex')
    .substring(0, 8)
  return join(cacheDir, `${sourceHash}.metadata.json`)
}

/**
 * Compose the secureStorage key for a per-server secret bucket.
 * `pluginSecrets` is a flat map — per-server secrets share it with top-level
 * plugin options (pluginOptionsStorage.ts) using a `${pluginId}/${server}`
 * composite key. `/` can't appear in plugin IDs (`name@marketplace`) or
 * server names (MCP identifier constraints), so it's unambiguous. Keeps the
 * SecureStorageData schema unchanged and the single-keychain-entry size
 * budget (~2KB stdin-safe, see INC-3028) shared across all plugin secrets.
 */
function serverSecretsKey(pluginId: string, serverName: string): string {
  return `${pluginId}/${serverName}`
}

/**
 * Load user configuration for an MCP server, merging non-sensitive values
 * (from settings.json) with sensitive values (from secureStorage keychain).
 * secureStorage wins on collision — schema determines destination so
 * collision shouldn't happen, but if a user hand-edits settings.json we
 * trust the more secure source.
 *
 * Returns null only if NEITHER source has anything — callers skip
 * ${user_config.X} substitution in that case.
 *
 * @param pluginId - Plugin identifier in "plugin@marketplace" format
 * @param serverName - MCP server name from DXT manifest
 */
/**
 * densable `QDe` — settings mcpServers[server] + `Un().readAsync(credentials)`
 * pluginSecrets[pluginId/server].
 */
export async function loadMcpServerUserConfig(
  pluginId: string,
  serverName: string,
  credentials?: unknown,
): Promise<UserConfigValues | null> {
  try {
    const nonSensitive =
      loadPluginConfigFromAllowedSources(pluginId).mcpServers?.[serverName]
    const storage = getSecureStorage()
    const data =
      typeof storage.readAsync === 'function'
        ? await storage.readAsync(credentials)
        : storage.read()
    const sensitive =
      data?.pluginSecrets?.[serverSecretsKey(pluginId, serverName)]

    if (!nonSensitive && !sensitive) {
      return null
    }

    logForDebugging(
      `Loaded user config for ${pluginId}/${serverName} (settings + secureStorage)`,
    )
    return { ...nonSensitive, ...sensitive }
  } catch (error) {
    logForDebugging(
      `Failed to load user config for ${pluginId}/${serverName}: ${error}`,
      { level: 'error' },
    )
    return null
  }
}

/**
 * Save user configuration for an MCP server, splitting by `schema[key].sensitive`.
 * Mirrors savePluginOptions (pluginOptionsStorage.ts:90) for top-level options:
 *   - `sensitive: true` → secureStorage (keychain on macOS, .credentials.json 0600 elsewhere)
 *   - everything else   → settings.json pluginConfigs[pluginId].mcpServers[serverName]
 *
 * Without this split, per-channel `sensitive: true` was a false sense of
 * security — the dialog masked the input but the save went to plaintext
 * settings.json anyway. H1 #3617646 (Telegram/Discord bot tokens in
 * world-readable .env) surfaced this as the gap to close.
 *
 * Writes are skipped if nothing in that category is present.
 *
 * @param pluginId - Plugin identifier in "plugin@marketplace" format
 * @param serverName - MCP server name from DXT manifest
 * @param config - User configuration values
 * @param schema - The userConfig schema for this server (manifest.user_config
 *   or channels[].userConfig) — drives the sensitive/non-sensitive split
 */
/**
 * densable `mtn` — split by `schema[key].sensitive`, mutate pluginSecrets,
 * persistSettingsForSource userSettings pluginConfigs via `tce` aliases.
 */
export async function saveMcpServerUserConfig(
  pluginId: string,
  serverName: string,
  config: UserConfigValues,
  schema: UserConfigSchema,
  storageV5?: unknown,
  credentials?: unknown,
): Promise<void> {
  try {
    const nonSensitive: UserConfigValues = {}
    const sensitive: Record<string, string> = {}

    for (const [key, value] of Object.entries(config)) {
      if (schema[key]?.sensitive === true) {
        sensitive[key] = String(value)
      } else {
        nonSensitive[key] = value
      }
    }

    const sensitiveKeysInThisSave = new Set(Object.keys(sensitive))
    const nonSensitiveKeysInThisSave = new Set(Object.keys(nonSensitive))
    const k = serverSecretsKey(pluginId, serverName)
    let scrubbedCount = 0
    const storage = getSecureStorage()
    const mutate = storage.mutate as
      | ((
          fn: (data: { pluginSecrets?: Record<string, unknown> }) => {
            pluginSecrets?: Record<string, unknown>
          },
          creds?: unknown,
        ) =>
          | Promise<{ success: boolean; warning?: string }>
          | { success: boolean; warning?: string })
      | undefined
    const mutator = (data: {
      pluginSecrets?: Record<string, unknown>
    }): typeof data => {
      const existing = data.pluginSecrets?.[k] as
        | Record<string, string>
        | undefined
      const scrubbed = existing
        ? Object.fromEntries(
            Object.entries(existing).filter(
              ([key]) => !nonSensitiveKeysInThisSave.has(key),
            ),
          )
        : undefined
      scrubbedCount =
        scrubbed && existing
          ? Object.keys(existing).length - Object.keys(scrubbed).length
          : 0
      if (Object.keys(sensitive).length === 0 && scrubbedCount === 0) {
        return data
      }
      return {
        ...data,
        pluginSecrets: {
          ...data.pluginSecrets,
          [k]: {
            ...scrubbed,
            ...sensitive,
          },
        },
      }
    }
    const result =
      typeof mutate === 'function'
        ? await mutate(mutator, credentials)
        : (() => {
            const existing = storage.read() ?? {}
            const next = mutator(existing)
            if (next === existing) return { success: true as const }
            return storage.update(next)
          })()
    if (!result.success) {
      throw new Error(
        `Failed to save sensitive config to secure storage for ${k}`,
      )
    }
    if (result.warning) {
      logForDebugging(`Server secrets save warning: ${result.warning}`, {
        level: 'warn',
      })
    }
    if (scrubbedCount > 0) {
      logForDebugging(
        `saveMcpServerUserConfig: scrubbed ${scrubbedCount} stale non-sensitive key(s) from secureStorage for ${k}`,
      )
    }

    const pluginConfigs = getSettingsForSource('userSettings')?.pluginConfigs
    const patch: Record<
      string,
      { mcpServers: Record<string, UserConfigValues> }
    > = {}
    let settingsScrubCount = 0
    for (const alias of pluginConfigIdAliases(pluginId)) {
      const keysToScrub = Object.keys(
        pluginConfigs?.[alias]?.mcpServers?.[serverName] ?? {},
      ).filter(key => sensitiveKeysInThisSave.has(key))
      const scrubbed = Object.fromEntries(
        keysToScrub.map(key => [key, undefined]),
      )
      const written = alias === pluginId ? nonSensitive : {}
      if (Object.keys(written).length > 0 || keysToScrub.length > 0) {
        patch[alias] = {
          mcpServers: {
            [serverName]: {
              ...written,
              ...scrubbed,
            } as UserConfigValues,
          },
        }
        settingsScrubCount += keysToScrub.length
      }
    }
    if (Object.keys(patch).length > 0) {
      const persisted = await persistSettingsForSource(
        'userSettings',
        { pluginConfigs: patch },
        undefined,
        storageV5,
      )
      if (persisted.error) {
        throw persisted.error
      }
      if (settingsScrubCount > 0) {
        logForDebugging(
          `saveMcpServerUserConfig: scrubbed ${settingsScrubCount} plaintext sensitive key(s) from settings.json for ${pluginId}/${serverName}`,
        )
      }
    }

    logForDebugging(
      `Saved user config for ${pluginId}/${serverName} (${Object.keys(nonSensitive).length} non-sensitive, ${Object.keys(sensitive).length} sensitive)`,
    )
  } catch (error) {
    const errorObj = toError(error)
    logForDebugging(
      `Failed to save user config for ${pluginId}/${serverName}: ${errorObj.message}`,
      { level: 'error' },
    )
    throw new Error(
      `Failed to save user configuration for ${pluginId}/${serverName}: ${errorObj.message}`,
    )
  }
}

/**
 * Validate user configuration values against DXT user_config schema
 */
export function validateUserConfig(
  values: UserConfigValues,
  schema: UserConfigSchema,
): { valid: boolean; errors: string[] } {
  const errors: string[] = []

  // Check each field in the schema
  for (const [key, fieldSchema] of Object.entries(schema)) {
    const value = values[key]

    // Check required fields
    if (fieldSchema.required && (value === undefined || value === '')) {
      errors.push(`${fieldSchema.title || key} is required but not provided`)
      continue
    }

    // Skip validation for optional fields that aren't provided
    if (value === undefined || value === '') {
      continue
    }

    // Type validation
    if (fieldSchema.type === 'string') {
      if (Array.isArray(value)) {
        // String arrays are allowed if multiple: true
        if (!fieldSchema.multiple) {
          errors.push(
            `${fieldSchema.title || key} must be a string, not an array`,
          )
        } else if (!value.every(v => typeof v === 'string')) {
          errors.push(`${fieldSchema.title || key} must be an array of strings`)
        }
      } else if (typeof value !== 'string') {
        errors.push(`${fieldSchema.title || key} must be a string`)
      }
    } else if (fieldSchema.type === 'number' && typeof value !== 'number') {
      errors.push(`${fieldSchema.title || key} must be a number`)
    } else if (fieldSchema.type === 'boolean' && typeof value !== 'boolean') {
      errors.push(`${fieldSchema.title || key} must be a boolean`)
    } else if (
      (fieldSchema.type === 'file' || fieldSchema.type === 'directory') &&
      typeof value !== 'string'
    ) {
      errors.push(`${fieldSchema.title || key} must be a path string`)
    }

    // Number range validation
    if (fieldSchema.type === 'number' && typeof value === 'number') {
      if (fieldSchema.min !== undefined && value < fieldSchema.min) {
        errors.push(
          `${fieldSchema.title || key} must be at least ${fieldSchema.min}`,
        )
      }
      if (fieldSchema.max !== undefined && value > fieldSchema.max) {
        errors.push(
          `${fieldSchema.title || key} must be at most ${fieldSchema.max}`,
        )
      }
    }
  }

  return { valid: errors.length === 0, errors }
}

/**
 * Generate MCP server configuration from DXT manifest
 */
async function generateMcpConfig(
  manifest: McpbManifest,
  extractedPath: string,
  userConfig: UserConfigValues = {},
): Promise<McpServerConfig> {
  // Lazy import: @anthropic-ai/mcpb barrel pulls in zod v3 schemas (~700KB of
  // bound closures). See dxt/helpers.ts for details.
  const { getMcpConfigForManifest } = await import('@anthropic-ai/mcpb')
  const mcpConfig = await getMcpConfigForManifest({
    manifest,
    extensionPath: extractedPath,
    systemDirs: getSystemDirectories(),
    userConfig,
    pathSeparator: '/',
  })

  if (!mcpConfig) {
    const error = new Error(
      `Failed to generate MCP server configuration from manifest "${manifest.name}"`,
    )
    logError(error)
    throw error
  }

  return mcpConfig as McpServerConfig
}

function withPluginIdRecorded(
  metadata: McpbCacheMetadata,
  pluginId: string,
): McpbCacheMetadata {
  const existing = metadata.pluginIds ?? []
  if (existing.includes(pluginId)) return metadata
  return { ...metadata, pluginIds: [...existing, pluginId] }
}

/**
 * Load cache metadata for an MCPB source
 */
async function loadCacheMetadata(
  cacheDir: string,
  source: string,
  pluginId?: string,
): Promise<McpbCacheMetadata | null> {
  const fs = getFsImplementation()
  const metadataPath = getMetadataPath(cacheDir, source)

  try {
    const content = await fs.readFile(metadataPath, { encoding: 'utf-8' })
    const parsed = jsonParse(content) as McpbCacheMetadata
    if (pluginId) {
      const updated = withPluginIdRecorded(parsed, pluginId)
      if (updated !== parsed) {
        await saveCacheMetadata(cacheDir, source, updated).catch(err => {
          logForDebugging(
            `Failed to note ${pluginId} in MCPB cache metadata: ${errorMessage(err)}`,
          )
        })
        return updated
      }
    }
    return parsed
  } catch (error) {
    const code = getErrnoCode(error)
    if (code === 'ENOENT') return null
    const errorObj = toError(error)
    logError(errorObj)
    logForDebugging(`Failed to load MCPB cache metadata: ${error}`, {
      level: 'error',
    })
    return null
  }
}

/**
 * Save cache metadata for an MCPB source
 */
async function saveCacheMetadata(
  cacheDir: string,
  source: string,
  metadata: McpbCacheMetadata,
): Promise<void> {
  const metadataPath = getMetadataPath(cacheDir, source)

  await getFsImplementation().mkdir(cacheDir)
  let toWrite = metadata
  if (metadata.pluginIds && metadata.pluginIds.length > 0) {
    try {
      const existingRaw = await getFsImplementation().readFile(metadataPath, {
        encoding: 'utf-8',
      })
      const existing = jsonParse(existingRaw) as McpbCacheMetadata
      const merged = Array.from(
        new Set([...(existing.pluginIds ?? []), ...metadata.pluginIds]),
      )
      toWrite = { ...metadata, pluginIds: merged }
    } catch {
      // No existing metadata or unreadable — write fresh
    }
  }
  await writeFile(metadataPath, jsonStringify(toWrite, null, 2), 'utf-8')
}

export type McpbCacheCleanupResult = {
  removedDirs: string[]
  removedMetadata: string[]
  keptSharedDirs: string[]
}

/**
 * Official 2.1.326 #329 (`JLa`): when uninstalling `pluginId`, remove extracted
 * MCPB/DXT bundle directories and metadata files that were referenced only by
 * `pluginId`, while preserving any bundle still referenced by another plugin.
 */
export async function removePluginMcpbCache(
  pluginId: string,
  cacheRootDir: string = getMcpbCacheRootDir(),
): Promise<McpbCacheCleanupResult> {
  const result: McpbCacheCleanupResult = {
    removedDirs: [],
    removedMetadata: [],
    keptSharedDirs: [],
  }
  try {
    const rootStat = await lstat(cacheRootDir).catch(() => null)
    if (!rootStat?.isDirectory()) return result

    // Collect metadata files both directly under cacheRootDir (flat layout)
    // and one directory down under per-plugin hash buckets.
    const metadataFiles: string[] = []
    const rootEntries = await readdir(cacheRootDir, { withFileTypes: true })
    for (const entry of rootEntries) {
      const fullPath = join(cacheRootDir, entry.name)
      if (entry.isFile() && entry.name.endsWith('.metadata.json')) {
        metadataFiles.push(fullPath)
      } else if (entry.isDirectory()) {
        const subEntries = await readdir(fullPath, {
          withFileTypes: true,
        }).catch(() => [])
        for (const sub of subEntries) {
          if (sub.isFile() && sub.name.endsWith('.metadata.json')) {
            metadataFiles.push(join(fullPath, sub.name))
          }
        }
      }
    }

    const fs = getFsImplementation()
    const metadataToDelete: string[] = []
    const metadataToRewrite: Array<{
      path: string
      metadata: McpbCacheMetadata
    }> = []
    const candidateDirs = new Set<string>()
    const stillReferencedDirs = new Set<string>()

    for (const metaPath of metadataFiles) {
      const st = await lstat(metaPath).catch(() => null)
      if (!st?.isFile()) {
        logForDebugging(
          `Not removing the extracted MCPB files of ${pluginId}: ${metaPath} is not a regular file`,
          { level: 'error' },
        )
        return result
      }
      let meta: McpbCacheMetadata | null = null
      try {
        const raw = await fs.readFile(metaPath, { encoding: 'utf-8' })
        meta = jsonParse(raw) as McpbCacheMetadata
      } catch {
        continue
      }
      if (!meta || typeof meta.extractedPath !== 'string') continue
      const normalizedExtracted = resolve(meta.extractedPath)
      const prevIds = Array.isArray(meta.pluginIds) ? meta.pluginIds : []
      const remainingIds = prevIds.filter(id => id !== pluginId)

      if (prevIds.length > 0 && remainingIds.length === 0) {
        metadataToDelete.push(metaPath)
        candidateDirs.add(normalizedExtracted)
        continue
      }

      stillReferencedDirs.add(normalizedExtracted)
      if (remainingIds.length < prevIds.length) {
        metadataToRewrite.push({
          path: metaPath,
          metadata: { ...meta, pluginIds: remainingIds },
        })
      }
    }

    for (const item of metadataToRewrite) {
      await writeFile(item.path, jsonStringify(item.metadata, null, 2), 'utf-8')
    }

    const normalizedRoot = resolve(cacheRootDir)
    for (const dir of candidateDirs) {
      if (stillReferencedDirs.has(dir)) {
        result.keptSharedDirs.push(dir)
        continue
      }
      // Safety: only remove directories inside the MCPB cache root
      if (
        !dir.startsWith(`${normalizedRoot}/`) &&
        !dir.startsWith(`${normalizedRoot}\\`)
      ) {
        continue
      }
      const trashPath = `${dir}.removing-${Date.now()}`
      try {
        await rename(dir, trashPath).catch(() => undefined)
        await rm(trashPath, { recursive: true, force: true }).catch(
          () => undefined,
        )
        await rm(dir, { recursive: true, force: true })
        result.removedDirs.push(dir)
      } catch (err) {
        if (!isENOENT(err)) {
          logForDebugging(
            `Failed to remove extracted MCPB ${dir}: ${errorMessage(err)}`,
            { level: 'error' },
          )
        }
      }
    }

    for (const metaPath of metadataToDelete) {
      try {
        await rm(metaPath, { force: true })
        result.removedMetadata.push(metaPath)
      } catch (err) {
        if (!isENOENT(err)) {
          logForDebugging(
            `Failed to remove MCPB metadata ${metaPath}: ${errorMessage(err)}`,
            { level: 'warn' },
          )
        }
      }
    }

    // Best-effort cleanup of empty per-plugin bucket directories under cacheRootDir
    for (const entry of rootEntries) {
      if (!entry.isDirectory()) continue
      const bucketDir = join(cacheRootDir, entry.name)
      const leftover = await readdir(bucketDir).catch(() => null)
      if (leftover && leftover.length === 0) {
        await rm(bucketDir, { recursive: true, force: true }).catch(
          () => undefined,
        )
      }
    }
  } catch (err) {
    if (!isENOENT(err)) {
      logForDebugging(
        `Failed to remove the extracted MCPB files of ${pluginId}: ${errorMessage(err)}`,
        { level: 'error' },
      )
    }
  }
  return result
}

const MCPB_MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024 // 100 MiB hard cap
const mcpbSsrfLookup = createSsrfGuardedLookup({ allowLoopback: false })
const MCPB_SENSITIVE_REDIRECT_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'cookie',
  'proxy-authorization',
])

function assertSafeMcpbUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid MCPB URL: ${rawUrl}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(
      `Refusing non-HTTPS MCPB download URL (${parsed.protocol}): ${rawUrl}`,
    )
  }
  if (isBlockedHostnameOrIp(parsed.hostname, { allowLoopback: false })) {
    throw new Error(
      `MCPB download URL blocked by SSRF guard: ${parsed.hostname} is a loopback, private, link-local, or cloud metadata address`,
    )
  }
  return parsed
}

/**
 * Download MCPB file from URL with HTTPS enforcement, SSRF DNS lookup pinning,
 * cross-origin redirect auth stripping, and streaming byte cap before buffering.
 */
async function downloadMcpb(
  url: string,
  destPath: string,
  onProgress?: ProgressCallback,
): Promise<Uint8Array> {
  logForDebugging(`Downloading MCPB from ${url}`)
  if (onProgress) {
    onProgress(`Downloading ${url}...`)
  }

  const started = performance.now()
  let fetchTelemetryFired = false
  try {
    const initialParsed = assertSafeMcpbUrl(url)
    let currentOrigin = initialParsed.origin
    const proxyOpts = getPluginDownloadProxyOptions(url)
    const response = await axios.get(url, {
      timeout: 120000, // 2 minute timeout
      responseType: 'stream',
      maxRedirects: 5, // Follow redirects (like curl -L)
      maxContentLength: MCPB_MAX_DOWNLOAD_BYTES,
      maxBodyLength: MCPB_MAX_DOWNLOAD_BYTES,
      ...(proxyOpts.httpsAgent
        ? {
            httpsAgent: proxyOpts.httpsAgent,
            httpAgent: proxyOpts.httpAgent,
            proxy: proxyOpts.proxy,
          }
        : {
            lookup: mcpbSsrfLookup,
          }),
      beforeRedirect: (options: {
        href?: string
        protocol?: string
        hostname?: string
        host?: string
        port?: string | number
        path?: string
        auth?: unknown
        headers?: Record<string, unknown>
      }) => {
        const formattedHost =
          options.host ??
          (options.hostname
            ? (options.hostname.includes(':') &&
              !options.hostname.startsWith('[')
                ? `[${options.hostname}]`
                : options.hostname) +
              (options.port !== undefined && options.port !== ''
                ? `:${String(options.port)}`
                : '')
            : '')
        const nextHref =
          typeof options.href === 'string' && options.href.length > 0
            ? options.href
            : options.protocol && formattedHost
              ? `${options.protocol}//${formattedHost}${options.path ?? ''}`
              : ''
        const nextParsed = assertSafeMcpbUrl(nextHref)
        if (nextParsed.origin !== currentOrigin) {
          if (options.headers) {
            for (const key of Object.keys(options.headers)) {
              if (MCPB_SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) {
                delete options.headers[key]
              }
            }
          }
          if ('auth' in options) {
            delete options.auth
          }
        }
        currentOrigin = nextParsed.origin
      },
    })

    const declaredLen = Number(response.headers?.['content-length'] ?? 0)
    if (Number.isFinite(declaredLen) && declaredLen > MCPB_MAX_DOWNLOAD_BYTES) {
      if (
        response.data &&
        typeof (response.data as { destroy?: () => void }).destroy ===
          'function'
      ) {
        ;(response.data as { destroy: () => void }).destroy()
      }
      throw new Error(
        `MCPB download exceeds maximum size of ${MCPB_MAX_DOWNLOAD_BYTES} bytes (Content-Length: ${declaredLen})`,
      )
    }

    let data: Uint8Array
    if (
      response.data instanceof Uint8Array ||
      response.data instanceof ArrayBuffer
    ) {
      const buf =
        response.data instanceof Uint8Array
          ? response.data
          : new Uint8Array(response.data)
      if (buf.byteLength > MCPB_MAX_DOWNLOAD_BYTES) {
        throw new Error(
          `MCPB download exceeds maximum size of ${MCPB_MAX_DOWNLOAD_BYTES} bytes`,
        )
      }
      data = buf
    } else if (
      response.data &&
      typeof (response.data as AsyncIterable<unknown>)[Symbol.asyncIterator] ===
        'function'
    ) {
      const chunks: Buffer[] = []
      let loaded = 0
      const stream = response.data as AsyncIterable<Uint8Array | string> & {
        destroy?: () => void
      }
      for await (const chunk of stream) {
        const buf =
          typeof chunk === 'string'
            ? Buffer.from(chunk)
            : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        loaded += buf.byteLength
        if (loaded > MCPB_MAX_DOWNLOAD_BYTES) {
          stream.destroy?.()
          throw new Error(
            `MCPB download exceeds maximum size of ${MCPB_MAX_DOWNLOAD_BYTES} bytes`,
          )
        }
        chunks.push(buf)
        if (declaredLen > 0 && onProgress) {
          const percent = Math.min(
            100,
            Math.round((loaded / declaredLen) * 100),
          )
          onProgress(`Downloading... ${percent}%`)
        }
      }
      data = new Uint8Array(Buffer.concat(chunks, loaded))
    } else {
      throw new Error('Unexpected MCPB response body type')
    }

    // Fire telemetry before writeFile — the event measures the network
    // fetch, not disk I/O. A writeFile EACCES would otherwise match
    // classifyFetchError's /permission denied/ → misreport as auth.
    logPluginFetch('mcpb', url, 'success', performance.now() - started)
    fetchTelemetryFired = true

    // Save to disk (binary data)
    await writeFile(destPath, Buffer.from(data))

    logForDebugging(`Downloaded ${data.length} bytes to ${destPath}`)
    if (onProgress) {
      onProgress('Download complete')
    }

    return data
  } catch (error) {
    if (!fetchTelemetryFired) {
      logPluginFetch(
        'mcpb',
        url,
        'failure',
        performance.now() - started,
        classifyFetchError(error),
      )
    }
    const errorMsg = errorMessage(error)
    const fullError = new Error(
      `Failed to download MCPB file from ${url}: ${errorMsg}`,
    )
    logError(fullError)
    throw fullError
  }
}

/**
 * Extract MCPB file and write contents to extraction directory.
 *
 * @param modes - name→mode map from `parseZipModes`. MCPB bundles can ship
 *   native MCP server binaries, so preserving the exec bit matters here.
 */
async function extractMcpbContents(
  unzipped: Record<string, Uint8Array>,
  extractPath: string,
  modes: Record<string, number>,
  onProgress?: ProgressCallback,
): Promise<void> {
  if (onProgress) {
    onProgress('Extracting files...')
  }

  // Create extraction directory
  await getFsImplementation().mkdir(extractPath)

  // Write all files. Filter directory entries from the count so progress
  // messages use the same denominator as filesWritten (which skips them).
  let filesWritten = 0
  const entries = Object.entries(unzipped).filter(([k]) => !k.endsWith('/'))
  const totalFiles = entries.length

  for (const [filePath, fileData] of entries) {
    // Directory entries (common in zip -r, Python zipfile, Java ZipOutputStream)
    // are filtered above — writeFile would create `bin/` as an empty regular
    // file, then mkdir for `bin/server` would fail with ENOTDIR. The
    // mkdir(dirname(fullPath)) below creates parent dirs implicitly.

    const fullPath = validatePathWithinBase(extractPath, filePath)
    const dir = dirname(fullPath)

    // Ensure directory exists (recursive handles already-existing)
    if (dir !== extractPath) {
      await getFsImplementation().mkdir(dir)
    }

    // Determine if text or binary
    const isTextFile =
      filePath.endsWith('.json') ||
      filePath.endsWith('.js') ||
      filePath.endsWith('.ts') ||
      filePath.endsWith('.txt') ||
      filePath.endsWith('.md') ||
      filePath.endsWith('.yml') ||
      filePath.endsWith('.yaml')

    if (isTextFile) {
      const content = new TextDecoder().decode(fileData)
      await writeFile(fullPath, content, 'utf-8')
    } else {
      await writeFile(fullPath, Buffer.from(fileData))
    }

    const mode = modes[filePath]
    if (mode && mode & 0o111) {
      // Swallow EPERM/ENOTSUP (NFS root_squash, some FUSE mounts) — losing +x
      // is the pre-PR behavior and better than aborting mid-extraction.
      await chmod(fullPath, mode & 0o777).catch(() => {})
    }

    filesWritten++
    if (onProgress && filesWritten % 10 === 0) {
      onProgress(`Extracted ${filesWritten}/${totalFiles} files`)
    }
  }

  logForDebugging(`Extracted ${filesWritten} files to ${extractPath}`)
  if (onProgress) {
    onProgress(`Extraction complete (${filesWritten} files)`)
  }
}

async function resolveSafeLocalMcpbPath(
  pluginPath: string,
  source: string,
): Promise<string> {
  const candidate = validatePathWithinBase(pluginPath, source)
  const realBase = await realpath(pluginPath)
  const basePrefix = realBase.endsWith(sep) ? realBase : realBase + sep
  try {
    const realTarget = await realpath(candidate)
    if (realTarget !== realBase && !realTarget.startsWith(basePrefix)) {
      throw new Error(
        `MCPB path '${source}' resolves outside the plugin directory`,
      )
    }
    return realTarget
  } catch (err) {
    if (!isENOENT(err)) throw err
    let cur = dirname(candidate)
    while (true) {
      try {
        const realAnc = await realpath(cur)
        if (realAnc !== realBase && !realAnc.startsWith(basePrefix)) {
          throw new Error(
            `MCPB path '${source}' traverses a symlink outside the plugin directory`,
          )
        }
        return candidate
      } catch (ancErr) {
        if (!isENOENT(ancErr)) throw ancErr
        const parent = dirname(cur)
        if (parent === cur) return candidate
        cur = parent
      }
    }
  }
}

/**
 * Check if an MCPB source has changed and needs re-extraction
 */
export async function checkMcpbChanged(
  source: string,
  pluginPath: string,
): Promise<boolean> {
  const fs = getFsImplementation()
  // Always validate local path containment up front (even on cache miss)
  const localPath = !isUrl(source)
    ? await resolveSafeLocalMcpbPath(pluginPath, source)
    : undefined
  const cacheDir = getMcpbCacheDir(pluginPath)
  const metadata = await loadCacheMetadata(cacheDir, source)

  if (!metadata) {
    // No cache metadata, needs loading
    return true
  }

  // Check if extraction directory still exists
  try {
    await fs.stat(metadata.extractedPath)
  } catch (error) {
    const code = getErrnoCode(error)
    if (code === 'ENOENT') {
      logForDebugging(`MCPB extraction path missing: ${metadata.extractedPath}`)
    } else {
      logForDebugging(
        `MCPB extraction path inaccessible: ${metadata.extractedPath}: ${error}`,
        { level: 'error' },
      )
    }
    return true
  }

  // For local files, check mtime
  if (localPath !== undefined) {
    let stats
    try {
      stats = await fs.stat(localPath)
    } catch (error) {
      const code = getErrnoCode(error)
      if (code === 'ENOENT') {
        logForDebugging(`MCPB source file missing: ${localPath}`)
      } else {
        logForDebugging(
          `MCPB source file inaccessible: ${localPath}: ${error}`,
          { level: 'error' },
        )
      }
      return true
    }

    const cachedTime = new Date(metadata.cachedAt).getTime()
    // Floor to match the ms precision of cachedAt (ISO string). Sub-ms
    // precision on mtimeMs would make a freshly-cached file appear "newer"
    // than its own cache timestamp when both happen in the same millisecond.
    const fileTime = Math.floor(stats.mtimeMs)

    if (fileTime > cachedTime) {
      logForDebugging(
        `MCPB file modified: ${new Date(fileTime)} > ${new Date(cachedTime)}`,
      )
      return true
    }
  }

  // For URLs, we'll re-check on explicit update (handled elsewhere)
  return false
}

/**
 * Load and extract an MCPB file, with caching and user configuration support
 *
 * @param source - MCPB file path or URL
 * @param pluginPath - Plugin directory path
 * @param pluginId - Plugin identifier in "plugin@marketplace" format (for config storage)
 * @param onProgress - Progress callback
 * @param providedUserConfig - User configuration values (for initial setup or reconfiguration)
 * @returns Success with MCP config, or needs-config status with schema
 */
/**
 * Official 2.1.352 (#350): Build placeholder user_config values (`${user_config.<key>}`)
 * for every key declared in an MCPB/DXT manifest so `claude plugin list --json`
 * displays the same `${user_config.*}` placeholders as non-bundle plugin servers
 * without leaking stored secrets or dropping unconfigured servers.
 */
export function buildUserConfigPlaceholders(
  schema: UserConfigSchema | undefined,
): UserConfigValues {
  const placeholders: UserConfigValues = {}
  if (!schema) return placeholders
  for (const key of Object.keys(schema)) {
    placeholders[key] = `\${user_config.${key}}`
  }
  return placeholders
}

export async function loadMcpbFile(
  source: string,
  pluginPath: string,
  pluginId: string,
  onProgress?: ProgressCallback,
  providedUserConfig?: UserConfigValues,
  forceConfigDialog?: boolean,
  options?: { preserveUserConfigPlaceholders?: boolean },
): Promise<McpbLoadResult | McpbNeedsConfigResult> {
  const fs = getFsImplementation()
  const cacheDir = getMcpbCacheDir(pluginPath)
  await fs.mkdir(cacheDir)

  logForDebugging(`Loading MCPB from source: ${source}`)

  // Check cache first
  const metadata = await loadCacheMetadata(cacheDir, source, pluginId)
  if (metadata && !(await checkMcpbChanged(source, pluginPath))) {
    logForDebugging(
      `Using cached MCPB from ${metadata.extractedPath} (hash: ${metadata.contentHash})`,
    )

    // Load manifest from cache
    const manifestPath = join(metadata.extractedPath, 'manifest.json')
    let manifestContent: string
    try {
      manifestContent = await fs.readFile(manifestPath, { encoding: 'utf-8' })
    } catch (error) {
      if (isENOENT(error)) {
        const err = new Error(`Cached manifest not found: ${manifestPath}`)
        logError(err)
        throw err
      }
      throw error
    }

    const manifestData = new TextEncoder().encode(manifestContent)
    const manifest = await parseAndValidateManifestFromBytes(manifestData)

    // Check for user_config requirement
    if (manifest.user_config && Object.keys(manifest.user_config).length > 0) {
      if (options?.preserveUserConfigPlaceholders) {
        const mcpConfig = await generateMcpConfig(
          manifest,
          metadata.extractedPath,
          buildUserConfigPlaceholders(manifest.user_config),
        )
        return {
          manifest,
          mcpConfig,
          extractedPath: metadata.extractedPath,
          contentHash: metadata.contentHash,
        }
      }

      // Server name from DXT manifest
      const serverName = manifest.name

      // Try to load existing config from settings.json or use provided config
      const savedConfig = await loadMcpServerUserConfig(pluginId, serverName)
      const userConfig = providedUserConfig || savedConfig || {}

      // Validate we have all required fields
      const validation = validateUserConfig(userConfig, manifest.user_config)

      // Return needs-config if: forced (reconfiguration) OR validation failed
      if (forceConfigDialog || !validation.valid) {
        return {
          status: 'needs-config',
          manifest,
          extractedPath: metadata.extractedPath,
          contentHash: metadata.contentHash,
          configSchema: manifest.user_config,
          existingConfig: savedConfig || {},
          validationErrors: validation.valid ? [] : validation.errors,
        }
      }

      // Save config if it was provided (first time or reconfiguration)
      if (providedUserConfig) {
        await saveMcpServerUserConfig(
          pluginId,
          serverName,
          providedUserConfig,
          manifest.user_config ?? {},
        )
      }

      // Generate MCP config WITH user config
      const mcpConfig = await generateMcpConfig(
        manifest,
        metadata.extractedPath,
        userConfig,
      )

      return {
        manifest,
        mcpConfig,
        extractedPath: metadata.extractedPath,
        contentHash: metadata.contentHash,
      }
    }

    // No user_config required - generate config without it
    const mcpConfig = await generateMcpConfig(manifest, metadata.extractedPath)

    return {
      manifest,
      mcpConfig,
      extractedPath: metadata.extractedPath,
      contentHash: metadata.contentHash,
    }
  }

  // Not cached or changed - need to download/load and extract
  let mcpbData: Uint8Array
  let mcpbFilePath: string

  if (isUrl(source)) {
    // Download from URL
    const sourceHash = createHash('md5')
      .update(source)
      .digest('hex')
      .substring(0, 8)
    mcpbFilePath = join(cacheDir, `${sourceHash}.mcpb`)
    mcpbData = await downloadMcpb(source, mcpbFilePath, onProgress)
  } else {
    // Load from local path (enforcing lexical + realpath containment within pluginPath)
    const localPath = await resolveSafeLocalMcpbPath(pluginPath, source)

    if (onProgress) {
      onProgress(`Loading ${source}...`)
    }

    try {
      mcpbData = await fs.readFileBytes(localPath)
      mcpbFilePath = localPath
    } catch (error) {
      if (isENOENT(error)) {
        const err = new Error(`MCPB file not found: ${localPath}`)
        logError(err)
        throw err
      }
      throw error
    }
  }

  // Generate content hash
  const contentHash = generateContentHash(mcpbData)
  logForDebugging(`MCPB content hash: ${contentHash}`)

  // Extract ZIP
  if (onProgress) {
    onProgress('Extracting MCPB archive...')
  }

  const unzipped = await unzipFile(Buffer.from(mcpbData))
  // fflate doesn't surface external_attr — parse the central directory so
  // native MCP server binaries keep their exec bit after extraction.
  const modes = parseZipModes(mcpbData)

  // Check for manifest.json
  const manifestData = unzipped['manifest.json']
  if (!manifestData) {
    const error = new Error('No manifest.json found in MCPB file')
    logError(error)
    throw error
  }

  // Parse and validate manifest
  const manifest = await parseAndValidateManifestFromBytes(manifestData)
  logForDebugging(
    `MCPB manifest: ${manifest.name} v${manifest.version} by ${manifest.author.name}`,
  )

  // Check if manifest has server config
  if (!manifest.server) {
    const error = new Error(
      `MCPB manifest for "${manifest.name}" does not define a server configuration`,
    )
    logError(error)
    throw error
  }

  // Extract to cache directory
  const extractPath = join(cacheDir, contentHash)
  await extractMcpbContents(unzipped, extractPath, modes, onProgress)

  // Check for user_config requirement
  if (manifest.user_config && Object.keys(manifest.user_config).length > 0) {
    if (options?.preserveUserConfigPlaceholders) {
      const mcpConfig = await generateMcpConfig(
        manifest,
        extractPath,
        buildUserConfigPlaceholders(manifest.user_config),
      )
      const newMetadata: McpbCacheMetadata = {
        source,
        contentHash,
        extractedPath: extractPath,
        cachedAt: new Date().toISOString(),
        lastChecked: new Date().toISOString(),
        pluginIds: [pluginId],
      }
      await saveCacheMetadata(cacheDir, source, newMetadata)
      return {
        manifest,
        mcpConfig,
        extractedPath: extractPath,
        contentHash,
      }
    }

    // Server name from DXT manifest
    const serverName = manifest.name

    // Try to load existing config from settings.json or use provided config
    const savedConfig = await loadMcpServerUserConfig(pluginId, serverName)
    const userConfig = providedUserConfig || savedConfig || {}

    // Validate we have all required fields
    const validation = validateUserConfig(userConfig, manifest.user_config)

    if (!validation.valid) {
      // Save cache metadata even though config is incomplete
      const newMetadata: McpbCacheMetadata = {
        source,
        contentHash,
        extractedPath: extractPath,
        cachedAt: new Date().toISOString(),
        lastChecked: new Date().toISOString(),
        pluginIds: [pluginId],
      }
      await saveCacheMetadata(cacheDir, source, newMetadata)

      // Return "needs configuration" status
      return {
        status: 'needs-config',
        manifest,
        extractedPath: extractPath,
        contentHash,
        configSchema: manifest.user_config,
        existingConfig: savedConfig || {},
        validationErrors: validation.errors,
      }
    }

    // Save config if it was provided (first time or reconfiguration)
    if (providedUserConfig) {
      await saveMcpServerUserConfig(
        pluginId,
        serverName,
        providedUserConfig,
        manifest.user_config ?? {},
      )
    }

    // Generate MCP config WITH user config
    if (onProgress) {
      onProgress('Generating MCP server configuration...')
    }

    const mcpConfig = await generateMcpConfig(manifest, extractPath, userConfig)

    // Save cache metadata
    const newMetadata: McpbCacheMetadata = {
      source,
      contentHash,
      extractedPath: extractPath,
      cachedAt: new Date().toISOString(),
      lastChecked: new Date().toISOString(),
      pluginIds: [pluginId],
    }
    await saveCacheMetadata(cacheDir, source, newMetadata)

    return {
      manifest,
      mcpConfig,
      extractedPath: extractPath,
      contentHash,
    }
  }

  // No user_config required - generate config without it
  if (onProgress) {
    onProgress('Generating MCP server configuration...')
  }

  const mcpConfig = await generateMcpConfig(manifest, extractPath)

  // Save cache metadata
  const newMetadata: McpbCacheMetadata = {
    source,
    contentHash,
    extractedPath: extractPath,
    cachedAt: new Date().toISOString(),
    lastChecked: new Date().toISOString(),
    pluginIds: [pluginId],
  }
  await saveCacheMetadata(cacheDir, source, newMetadata)

  logForDebugging(
    `Successfully loaded MCPB: ${manifest.name} (extracted to ${extractPath})`,
  )

  return {
    manifest,
    mcpConfig: mcpConfig as McpServerConfig,
    extractedPath: extractPath,
    contentHash,
  }
}

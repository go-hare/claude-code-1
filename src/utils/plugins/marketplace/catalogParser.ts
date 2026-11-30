/**
 * Marketplace catalog parsing, Zod issue formatting, plugin hoisting,
 * storageV5 text readers, and cached catalog persistence/reading.
 */

import { logForDebugging } from '../../debug.js'
import {
  ConfigParseError,
  errorMessage,
  getErrnoCode,
  isENOENT,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../../errors.js'
import { getFsImplementation } from '../../fsOperations.js'
import { jsonParse } from '../../slowOperations.js'
import { isHoverRestOn } from '../../storageV5/hoverRestPin.js'
import {
  applyMarketplacePluginRoot,
  isBareMarketplacePluginSource,
} from '../marketplacePluginRoot.js'
import {
  type KnownMarketplace,
  type MarketplaceSource,
  type PluginMarketplace,
  PluginMarketplaceEntrySchema,
  PluginMarketplaceSchema,
  validateOfficialNameSource,
} from '../schemas.js'
import { join } from 'path'
import { z } from 'zod/v4'
import {
  asKnownMarketplacesStorage,
  isMarketplaceStorageErrno,
  type KnownMarketplacesStorageV5,
  marketplaceCacheFormKey,
  marketplaceCatalogHint,
  type MarketplaceCatalogHint,
  marketplaceCatalogMissing,
  marketplaceHostFilePath,
  marketplaceJsonTreeKey,
  type MarketplaceProgressCallback,
  reservedMarketplaceLoadRefusal,
  safeCallProgress,
  storageTelemetryCode,
} from './types.js'

/** densable `fo` — kinds `yo` treats as already-classified sources. */
const MARKETPLACE_PLUGIN_SOURCE_KINDS = new Set([
  'npm',
  'url',
  'github',
  'git-subdir',
  'archive',
  'command',
  'unsupported',
])

/** densable `vo`. */
const BARE_SOURCE_WITHOUT_PLUGIN_ROOT =
  'Bare source names resolve under metadata.pluginRoot, which this marketplace does not set (or sets to a path outside the marketplace root). Use a "./relative/path" source, or set metadata.pluginRoot to allow bare names.'

/** densable `_o`. */
const MARKETPLACE_ISSUE_KEY = /^[A-Za-z0-9_$.-]{1,40}$/

/** densable `So` / `ko`. */
const MARKETPLACE_ISSUE_LIST_CAP = 3

const MARKETPLACE_ISSUE_MESSAGE_CAP = 160

type MarketplaceZodIssue = {
  path: PropertyKey[]
  code: string
  message: string
  keys?: string[]
  errors?: MarketplaceZodIssue[][]
}

/** densable `Z` — entry carries a `source` field for `os`. */
function marketplaceEntryHasSource(
  entry: unknown,
): entry is { source: unknown } {
  return typeof entry === 'object' && entry !== null && 'source' in entry
}

/** densable `yo`. */
function isUnknownMarketplacePluginSourceKind(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false
  const source = (entry as { source?: unknown }).source
  if (!source || typeof source !== 'object') return false
  const kind = (source as { source?: unknown }).source
  return typeof kind === 'string' && !MARKETPLACE_PLUGIN_SOURCE_KINDS.has(kind)
}

/** densable `Ft`. */
function formatMarketplaceIssueKey(key: string): string {
  return MARKETPLACE_ISSUE_KEY.test(key) ? key : '<key>'
}

/**
 * densable `$t` / `d` — collapse runs of spaces, cap, ellipsis.
 * Grapheme callee `e`/`Gzd` is not uniquely locked; slice the collapsed text.
 */
function collapseMarketplaceIssueMessage(
  message: string,
  max = MARKETPLACE_ISSUE_MESSAGE_CAP,
): string {
  const collapsed = String(message).replace(/ {2,}/g, ' ').trim()
  return collapsed.length > max ? `${collapsed.slice(0, max)}\u2026` : collapsed
}

/** densable `ns`. */
function formatMarketplaceZodIssues(issues: MarketplaceZodIssue[]): string {
  const shown = issues.slice(0, MARKETPLACE_ISSUE_LIST_CAP).map(issue => {
    const path = issue.path.map(String).map(formatMarketplaceIssueKey).join('.')
    const detail =
      issue.code === 'unrecognized_keys'
        ? `Unrecognized ${issue.keys?.length === 1 ? 'field' : 'fields'}: ${(issue.keys ?? []).map(formatMarketplaceIssueKey).join(', ')}`
        : collapseMarketplaceIssueMessage(issue.message)
    return path ? `${path}: ${detail}` : detail
  })
  const extra = issues.length - shown.length
  return extra > 0 ? `${shown.join(', ')} (+${extra} more)` : shown.join(', ')
}

/** densable `bo`. */
function formatMarketplaceSourceUnionIssues(
  issues: MarketplaceZodIssue[],
): string | undefined {
  const sourceIssue = issues.find(
    issue => issue.path.length === 1 && issue.path[0] === 'source',
  )
  if (!sourceIssue || sourceIssue.code !== 'invalid_union') return
  const branch = sourceIssue.errors?.find(
    errors =>
      !errors.some(
        issue =>
          issue.path.length === 0 ||
          (issue.code === 'invalid_value' && issue.path[0] === 'source'),
      ),
  )
  if (!branch || branch.length === 0) return
  return formatMarketplaceZodIssues(
    branch.map(issue => ({ ...issue, path: ['source', ...issue.path] })),
  )
}

/** densable `ho` — stub named unparseable entries, drop nameless. */
function hoistMarketplacePlugins(plugins: unknown[]): unknown[] {
  const entrySchema = PluginMarketplaceEntrySchema()
  const nameSchema = z.object({ name: z.string().min(1) }).passthrough()
  return plugins.flatMap((entry, index) => {
    const parsed = entrySchema.safeParse(entry)
    if (parsed.success) {
      const source = parsed.data.source
      if (
        typeof source === 'object' &&
        source !== null &&
        source.source === 'unsupported' &&
        'error' in source &&
        source.error !== undefined
      ) {
        return [{ ...parsed.data, source: { source: 'unsupported' as const } }]
      }
      return [parsed.data]
    }
    const name = nameSchema.safeParse(entry).data?.name
    const rawIssues = parsed.error.issues as MarketplaceZodIssue[]
    const issues = rawIssues
      .map(issue => `${issue.path.join('.')}: ${issue.message}`)
      .join(', ')
    if (name) {
      logForDebugging(
        `Stubbing unparseable marketplace plugin entry (${name}): ${issues}`,
        { level: 'warn' },
      )
      const sourceValue = marketplaceEntryHasSource(entry)
        ? entry.source
        : undefined
      const error = isBareMarketplacePluginSource(sourceValue)
        ? BARE_SOURCE_WITHOUT_PLUGIN_ROOT
        : isUnknownMarketplacePluginSourceKind(entry)
          ? undefined
          : (formatMarketplaceSourceUnionIssues(rawIssues) ??
            formatMarketplaceZodIssues(rawIssues))
      return [
        {
          name,
          source: {
            source: 'unsupported' as const,
            ...(error ? { error } : {}),
          },
          strict: true,
        },
      ]
    }
    logForDebugging(
      `Dropping unparseable marketplace plugin entry (index ${index}): ${issues}`,
      { level: 'warn' },
    )
    return []
  })
}

/** densable `MR` + `jS` — `preprocess(Mo, Io())` then ho. */
export function parseMarketplaceCatalogText(
  text: string,
  filePath: string,
): PluginMarketplace {
  let data: unknown
  try {
    data = jsonParse(text)
  } catch (error) {
    throw new ConfigParseError(
      `Invalid JSON in ${filePath}: ${errorMessage(error)}`,
      filePath,
      text,
    )
  }
  data = applyMarketplacePluginRoot(data)
  if (data !== null && typeof data === 'object' && 'plugins' in data) {
    const rec = data as { plugins?: unknown }
    if (Array.isArray(rec.plugins)) {
      data = { ...rec, plugins: hoistMarketplacePlugins(rec.plugins) }
    }
  }
  const parsed = PluginMarketplaceSchema().safeParse(data)
  if (!parsed.success) {
    throw new ConfigParseError(
      `Invalid schema: ${filePath} ${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join(', ')}`,
      filePath,
      data,
    )
  }
  return parsed.data
}

/** densable `ISt`. */
export async function parseMarketplaceCatalogFile(
  filePath: string,
): Promise<PluginMarketplace> {
  const fs = getFsImplementation()
  const text = await fs.readFile(filePath, { encoding: 'utf-8' })
  return parseMarketplaceCatalogText(text, filePath)
}

/** densable `Vfe`. */
async function readMarketplaceStorageText(
  storage: KnownMarketplacesStorageV5,
  key: unknown,
): Promise<string | null> {
  const loaded = await storage.read([key])
  if (!loaded.ok) {
    throw new Error(
      `Failed to read cached marketplace: ${errorMessage(loaded.error)}`,
    )
  }
  const item = loaded.value.items[0]
  if (item === undefined) {
    throw new Error(
      'Failed to read cached marketplace: the backend returned no item for the key',
    )
  }
  return item.found ? Buffer.from(item.value ?? []).toString('utf-8') : null
}

/** densable `FFe`. */
async function readMarketplaceHostText(
  storage: KnownMarketplacesStorageV5,
  space: 'system' | 'workspace',
  filePath: string,
): Promise<{ text: string } | { absent: string }> {
  if (filePath === '') {
    return { absent: 'ENOENT' }
  }
  const hostFiles = storage.hostFiles
  if (hostFiles === undefined) {
    throw new Error(`Failed to read the marketplace file ${filePath}`)
  }
  const result = await hostFiles.readText(
    marketplaceHostFilePath(space, filePath),
  )
  if (!result.ok) {
    throw Object.assign(
      new Error(
        `Failed to read the marketplace file ${filePath}: ${errorMessage(result.error)}`,
      ),
      { cause: result.error },
    )
  }
  return result.value.found
    ? { text: result.value.value }
    : { absent: 'ENOENT' }
}

/** densable `PBo`. */
export async function readMarketplaceHostWorkspaceText(
  storage: KnownMarketplacesStorageV5,
  filePath: string,
): Promise<string> {
  const nested = await readMarketplaceHostText(storage, 'workspace', filePath)
  if ('absent' in nested) {
    throw Object.assign(
      new Error(`ENOENT: no such file or directory, open '${filePath}'`),
      { code: 'ENOENT' },
    )
  }
  return nested.text
}

/** densable `xBo`. */
export async function readMarketplaceTreeTextOrThrow(
  storage: KnownMarketplacesStorageV5,
  key: unknown,
): Promise<string> {
  const text = await readMarketplaceStorageText(storage, key)
  if (text === null) {
    throw marketplaceCatalogMissing()
  }
  return text
}

/** densable `xSt`. */
export async function marketplaceJsonExistsViaV5(
  storage: KnownMarketplacesStorageV5 | undefined,
  filePath: string,
  disk: () => Promise<boolean>,
): Promise<boolean> {
  const key =
    isHoverRestOn() && storage !== undefined
      ? marketplaceJsonTreeKey(filePath)
      : null
  if (storage === undefined || key === null) {
    return disk()
  }
  if (typeof storage.statMeta !== 'function') {
    return disk()
  }
  const meta = await storage.statMeta(key)
  if (meta.ok) {
    return true
  }
  return isMarketplaceStorageErrno(storageTelemetryCode(meta.error))
    ? disk()
    : false
}

/** densable `XLn` — marketplaceCache scope for `scopeKind`. */
function marketplaceCacheScope(name: string): {
  namespace: 'marketplaceCache'
  marketplace: string
} {
  return { namespace: 'marketplaceCache', marketplace: name }
}

/** densable `RBo`. */
export async function publishUrlMarketplaceCatalog(
  storage: KnownMarketplacesStorageV5,
  source: MarketplaceSource,
  catalogText: string,
  parsePath: string,
  cacheDir: string,
  onProgress?: MarketplaceProgressCallback,
): Promise<
  | { published: { marketplace: PluginMarketplace; cachePath: string } }
  | { declined: PluginMarketplace }
> {
  let marketplace: PluginMarketplace
  try {
    marketplace = parseMarketplaceCatalogText(catalogText, parsePath)
  } catch (error) {
    throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
      `Failed to parse marketplace file at ${parsePath}: ${errorMessage(error)}`,
      'failed to parse fetched marketplace catalog',
    )
  }
  const reserved = validateOfficialNameSource(marketplace.name, source)
  if (reserved) {
    throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
      reserved,
      'marketplace reserved-name/source validation failed',
    )
  }
  if (
    marketplace.name === '' ||
    marketplace.name === '.' ||
    marketplace.name === '..' ||
    marketplace.name.includes('/') ||
    marketplace.name.includes('\\') ||
    marketplace.name.includes('\0')
  ) {
    throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
      `Marketplace name ${JSON.stringify(marketplace.name)} is not a plain directory name; refusing to cache it`,
      'fetched url marketplace name is not a plain cache component',
    )
  }
  const key = marketplaceCacheFormKey(marketplace.name, 'catalog')
  if (key === null) {
    return { declined: marketplace }
  }
  const cachePath = join(cacheDir, marketplace.name)
  safeCallProgress(onProgress, 'Saving marketplace to cache')
  if (typeof storage.write !== 'function') {
    throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
      'Failed to write marketplace catalog: write is not available',
      'failed to write marketplace catalog (v5 backend error)',
    )
  }
  const writeCatalog = () =>
    storage.write!(key, catalogText, {
      publishDiscipline: 'atomic',
      mode: 438 & ~process.umask(),
    })
  let written = await writeCatalog()
  const writeError = written.ok ? undefined : written.error
  const writeCode =
    writeError &&
    typeof writeError === 'object' &&
    'code' in writeError &&
    writeError.code === 'Failed'
  const holdingClone =
    writeCode &&
    typeof storage.scopeKind === 'function' &&
    (await storage.scopeKind(marketplaceCacheScope(marketplace.name)).then(
      result => result.ok && result.value.kind === 'directory',
      () => false,
    ))
  const errnoRetry =
    writeCode && isMarketplaceStorageErrno(storageTelemetryCode(writeError))
  if (!written.ok && writeCode && (errnoRetry || holdingClone)) {
    try {
      await getFsImplementation().rm(cachePath, {
        recursive: true,
        force: true,
      })
    } catch (error) {
      throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
        `Failed to finalize marketplace cache. Please manually delete the directory at ${cachePath} if it exists and try again.\n\nTechnical details: ${errorMessage(error)}`,
        'failed to remove a clone directory holding the url catalog name',
      )
    }
    written = await writeCatalog()
  }
  if (!written.ok) {
    throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
      `Failed to write marketplace catalog: ${errorMessage(written.error)}`,
      'failed to write marketplace catalog (v5 backend error)',
    )
  }
  return { published: { marketplace, cachePath } }
}

/** densable `Zfe`. */
export async function readCachedMarketplaceZfe(
  installLocation: string,
  storage: KnownMarketplacesStorageV5 | undefined,
  hint: MarketplaceCatalogHint | null,
): Promise<PluginMarketplace> {
  const nestedPath = join(installLocation, '.claude-plugin', 'marketplace.json')
  const key = hint?.kind === 'key' ? hint.key : null
  if (isHoverRestOn() && storage !== undefined && hint?.kind === 'hostFolder') {
    let nested: { text: string } | { absent: string }
    try {
      nested = await readMarketplaceHostText(storage, hint.space, nestedPath)
    } catch (error) {
      const code = getErrnoCode(error)
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        nested = { absent: code }
      } else {
        throw error
      }
    }
    if ('text' in nested) {
      return parseMarketplaceCatalogText(nested.text, nestedPath)
    }
    const direct = await readMarketplaceHostText(
      storage,
      hint.space,
      installLocation,
    )
    if ('text' in direct) {
      return parseMarketplaceCatalogText(direct.text, installLocation)
    }
    throw Object.assign(
      new Error(`ENOENT: no such file or directory, open '${installLocation}'`),
      { code: 'ENOENT' },
    )
  }
  if (
    isHoverRestOn() &&
    storage !== undefined &&
    key?.namespace === 'marketplaceCache' &&
    key.form === 'manifest'
  ) {
    const text = await readMarketplaceStorageText(storage, key)
    if (text !== null) {
      return parseMarketplaceCatalogText(text, nestedPath)
    }
  } else if (
    isHoverRestOn() &&
    storage !== undefined &&
    key?.namespace === 'marketplaceCache' &&
    'relPath' in key
  ) {
    const treeText = await readMarketplaceStorageText(storage, key)
    if (treeText !== null) {
      return parseMarketplaceCatalogText(treeText, nestedPath)
    }
    const catalogText = await readMarketplaceStorageText(storage, {
      namespace: 'marketplaceCache',
      marketplace: String(key.marketplace),
      form: 'catalog',
    })
    if (catalogText === null) {
      throw marketplaceCatalogMissing()
    }
    return parseMarketplaceCatalogText(catalogText, installLocation)
  } else {
    try {
      return await parseMarketplaceCatalogFile(nestedPath)
    } catch (error) {
      if (error instanceof ConfigParseError) {
        throw error
      }
      const code = getErrnoCode(error)
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error
      }
    }
  }
  if (
    isHoverRestOn() &&
    storage !== undefined &&
    key?.namespace === 'marketplaceCache' &&
    key.form === 'catalog'
  ) {
    const text = await readMarketplaceStorageText(storage, key)
    if (text === null) {
      throw marketplaceCatalogMissing()
    }
    return parseMarketplaceCatalogText(text, installLocation)
  }
  return parseMarketplaceCatalogFile(installLocation)
}

/** densable `RSt`. */
export async function readMarketplaceCacheEntry(
  storageV5: unknown,
  name: string,
  entry: KnownMarketplace,
): Promise<PluginMarketplace | null> {
  const reason = reservedMarketplaceLoadRefusal(name, entry)
  if (reason) {
    logForDebugging(`Refusing to load marketplace '${name}': ${reason}`, {
      level: 'warn',
    })
    return null
  }
  const backend = asKnownMarketplacesStorage(storageV5)
  try {
    const hint =
      isHoverRestOn() && backend !== undefined
        ? marketplaceCatalogHint(name, entry.source, entry.installLocation)
        : null
    return await readCachedMarketplaceZfe(entry.installLocation, backend, hint)
  } catch (error) {
    if (isENOENT(error)) {
      return null
    }
    logForDebugging(
      `Failed to read cached marketplace ${name}: ${errorMessage(error)}`,
      { level: 'warn' },
    )
    return null
  }
}

/**
 * Parse and validate JSON file with a Zod schema
 */
async function parseFileWithSchema<T>(
  filePath: string,
  schema: {
    safeParse: (data: unknown) => {
      success: boolean
      data?: T
      error?: {
        issues: Array<{ path: PropertyKey[]; message: string }>
      }
    }
  },
  preprocess?: (data: unknown) => unknown,
): Promise<T> {
  const fs = getFsImplementation()
  const content = await fs.readFile(filePath, { encoding: 'utf-8' })
  let data: unknown
  try {
    data = jsonParse(content)
  } catch (error) {
    throw new ConfigParseError(
      `Invalid JSON in ${filePath}: ${errorMessage(error)}`,
      filePath,
      content,
    )
  }
  const result = schema.safeParse(preprocess ? preprocess(data) : data)
  if (!result.success) {
    throw new ConfigParseError(
      `Invalid schema: ${filePath} ${result.error?.issues.map(e => `${e.path.join('.')}: ${e.message}`).join(', ')}`,
      filePath,
      data,
    )
  }
  return result.data!
}

/**
 * Read a cached marketplace from disk without updating it
 *
 * @param installLocation - Path to the cached marketplace
 * @returns The marketplace object
 * @throws If marketplace file not found or invalid
 */
export async function readCachedMarketplace(
  installLocation: string,
): Promise<PluginMarketplace> {
  // For git-sourced directories, the manifest lives at .claude-plugin/marketplace.json.
  // For url/file/directory sources it is the installLocation itself.
  // Try the nested path first; fall back to installLocation when it is a plain file
  // (ENOTDIR) or the nested file is simply missing (ENOENT).
  const nestedPath = join(installLocation, '.claude-plugin', 'marketplace.json')
  try {
    return await parseFileWithSchema(
      nestedPath,
      PluginMarketplaceSchema(),
      applyMarketplacePluginRoot,
    )
  } catch (e) {
    if (e instanceof ConfigParseError) throw e
    const code = getErrnoCode(e)
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw e
  }
  return await parseFileWithSchema(
    installLocation,
    PluginMarketplaceSchema(),
    applyMarketplacePluginRoot,
  )
}

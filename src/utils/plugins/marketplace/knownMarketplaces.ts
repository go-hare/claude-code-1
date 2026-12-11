/**
 * Known marketplaces registry persistence, settings declarations,
 * lock/serial-queue coordination, seed registration, and auto-update toggling.
 */

import { logEvent } from '../../../services/analytics/index.js'
import { logForDebugging } from '../../debug.js'
import {
  ConfigParseError,
  errorMessage,
  getErrnoCode,
  isENOENT,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../../errors.js'
import { getFsImplementation } from '../../fsOperations.js'
import * as lockfile from '../../lockfile.js'
import {
  getInitialSettings,
  getSettingsForSource,
  updateSettingsForSource,
} from '../../settings/settings.js'
import {
  jsonParse,
  jsonStringify,
  writeFileSync_DEPRECATED,
} from '../../slowOperations.js'
import { isHoverRestOn } from '../../storageV5/hoverRestPin.js'
import {
  getAddDirEnabledPlugins,
  getAddDirExtraMarketplaces,
} from '../addDirPluginSettings.js'
import { filterKnownMarketplacesForManagedTakeover } from '../marketplaceHelpers.js'
import {
  OFFICIAL_MARKETPLACE_NAME,
  OFFICIAL_MARKETPLACE_SOURCE,
} from '../officialMarketplace.js'
import { getPluginSeedDirs } from '../pluginDirectories.js'
import { parsePluginIdentifier } from '../pluginIdentifier.js'
import {
  type KnownMarketplace,
  KnownMarketplacesFileSchema,
} from '../schemas.js'
import {
  getNonRepoEnabledPlugins,
  getNonRepoExtraKnownMarketplaces,
  shouldSkipWorktreeRepoPluginSettings,
} from '../worktreePluginSettings.js'
import isEqual from 'lodash-es/isEqual.js'
import { readFileSync, realpathSync, statSync } from 'fs'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'path'
import { readCachedMarketplace } from './catalogParser.js'
import {
  asKnownMarketplacesStorage,
  type DeclaredMarketplace,
  getKnownMarketplacesFile,
  getMarketplacesCacheDir,
  getOwnMarketplaceEntry,
  type KnownMarketplacesConfig,
  knownMarketplacesRegistryKey,
  seedDirFor,
} from './types.js'

/**
 * Get declared marketplace intent from merged settings and --add-dir sources.
 * This is what SHOULD exist — used by the reconciler to find gaps.
 *
 * The official marketplace is implicitly declared with `sourceIsFallback: true`
 * when any enabled plugin references it.
 */
export function getDeclaredMarketplaces(): Record<string, DeclaredMarketplace> {
  const implicit: Record<string, DeclaredMarketplace> = {}
  const skipRepoSettings = shouldSkipWorktreeRepoPluginSettings()

  // Only the official marketplace can be implicitly declared — it's the one
  // built-in source we know. Other marketplaces have no default source to inject.
  // Explicitly-disabled entries (value: false) don't count.
  // Official 2.1.326 #330: in isolated worktree sessions, skip repo-level
  // enabledPlugins and extraKnownMarketplaces from project/local settings.
  const enabledPlugins = {
    ...getAddDirEnabledPlugins(),
    ...(skipRepoSettings
      ? getNonRepoEnabledPlugins()
      : (getInitialSettings().enabledPlugins ?? {})),
  }
  for (const [pluginId, value] of Object.entries(enabledPlugins)) {
    if (
      value &&
      parsePluginIdentifier(pluginId).marketplace === OFFICIAL_MARKETPLACE_NAME
    ) {
      implicit[OFFICIAL_MARKETPLACE_NAME] = {
        source: OFFICIAL_MARKETPLACE_SOURCE,
        sourceIsFallback: true,
      }
      break
    }
  }

  // Lowest precedence: implicit < --add-dir < merged settings.
  // An explicit extraKnownMarketplaces entry for claude-plugins-official
  // in --add-dir or settings wins.
  return {
    ...implicit,
    ...getAddDirExtraMarketplaces(),
    ...(skipRepoSettings
      ? getNonRepoExtraKnownMarketplaces()
      : (getInitialSettings().extraKnownMarketplaces ?? {})),
  } as unknown as Record<string, DeclaredMarketplace>
}

function normalizePathForContainment(targetPath: string): string {
  const abs = resolve(targetPath)
  try {
    return realpathSync(abs)
  } catch (err) {
    if (!isENOENT(err)) {
      return abs
    }
    // Resolve the deepest existing ancestor so a not-yet-created file under a
    // symlinked directory (e.g. /tmp/mp/newfile.ts vs /private/tmp/mp on macOS)
    // still resolves to the canonical parent root.
    const trailing: string[] = []
    let cur = abs
    while (true) {
      const parent = dirname(cur)
      if (parent === cur) {
        return abs
      }
      trailing.push(basename(cur))
      cur = parent
      try {
        return join(realpathSync(cur), ...trailing.reverse())
      } catch (ancestorErr) {
        if (!isENOENT(ancestorErr)) {
          return abs
        }
      }
    }
  }
}

export function isPathInsideDir(targetPath: string, baseDir: string): boolean {
  const normTarget = normalizePathForContainment(targetPath)
  const normBase = normalizePathForContainment(baseDir)
  const rel = relative(normBase, normTarget)
  return (
    rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
  )
}

type KnownMarketplacesSyncCacheEntry = {
  filePath: string
  mtimeMs: number
  size: number
  config: KnownMarketplacesConfig
}

let knownMarketplacesSyncCache: KnownMarketplacesSyncCacheEntry | null = null

function readKnownMarketplacesSyncCached(): KnownMarketplacesConfig {
  const filePath = getKnownMarketplacesFile()
  try {
    const st = statSync(filePath)
    if (
      knownMarketplacesSyncCache !== null &&
      knownMarketplacesSyncCache.filePath === filePath &&
      knownMarketplacesSyncCache.mtimeMs === st.mtimeMs &&
      knownMarketplacesSyncCache.size === st.size
    ) {
      return knownMarketplacesSyncCache.config
    }
    const raw = readFileSync(filePath, 'utf-8')
    const parsed = jsonParse(raw) as KnownMarketplacesConfig
    knownMarketplacesSyncCache = {
      filePath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      config: parsed,
    }
    return parsed
  } catch {
    knownMarketplacesSyncCache = null
    return {}
  }
}

function collectLocalMarketplaceRoots(
  config: KnownMarketplacesConfig,
): string[] {
  const roots: string[] = []
  for (const entry of Object.values(config)) {
    if (!entry) continue
    if (
      entry.source &&
      (entry.source.source === 'directory' || entry.source.source === 'file') &&
      typeof entry.source.path === 'string' &&
      entry.source.path !== ''
    ) {
      roots.push(entry.source.path)
    }
    if (
      entry.source &&
      (entry.source.source === 'directory' || entry.source.source === 'file') &&
      typeof entry.installLocation === 'string' &&
      entry.installLocation !== ''
    ) {
      roots.push(entry.installLocation)
    }
  }
  roots.push(getMarketplacesCacheDir())
  return roots
}

/**
 * #57 (2.1.339): Synchronous check whether `filePath` falls inside a plugin
 * directory loaded from a local marketplace folder (`known_marketplaces.json`
 * directory/file sources or `plugins/marketplaces/`). Used by Edit/Write
 * permission evaluation to ask first in `default` and `acceptEdits` modes.
 */
export function isPathInLocalMarketplacePluginSync(
  filePath: string,
  knownMarketplacesOverride?: KnownMarketplacesConfig,
): boolean {
  if (!filePath) return false
  const config =
    knownMarketplacesOverride !== undefined
      ? knownMarketplacesOverride
      : readKnownMarketplacesSyncCached()
  for (const root of collectLocalMarketplaceRoots(config)) {
    if (isPathInsideDir(filePath, root)) {
      return true
    }
  }
  return false
}

/**
 * #57 (2.1.339): Async check whether `filePath` falls inside a plugin
 * directory loaded from a local marketplace folder.
 */
export async function isPathInLocalMarketplacePlugin(
  filePath: string,
  storageV5?: unknown,
): Promise<boolean> {
  if (!filePath) return false
  const config = await loadKnownMarketplacesConfigSafe(storageV5)
  return isPathInLocalMarketplacePluginSync(filePath, config)
}

/**
 * Find which editable settings source declared a marketplace.
 * Checks in reverse precedence order (highest priority last) so the
 * result is the source that "wins" in the merged view.
 * Returns null if the marketplace isn't declared in any editable source.
 */
function getMarketplaceDeclaringSource(
  name: string,
): 'userSettings' | 'projectSettings' | 'localSettings' | null {
  // Check highest-precedence editable sources first — the one that wins
  // in the merged view is the one we should write back to.
  const editableSources: Array<
    'localSettings' | 'projectSettings' | 'userSettings'
  > = ['localSettings', 'projectSettings', 'userSettings']

  for (const source of editableSources) {
    const settings = getSettingsForSource(source)
    if (settings?.extraKnownMarketplaces?.[name]) {
      return source
    }
  }
  return null
}

/**
 * Save a marketplace entry to settings (intent layer).
 * Does NOT touch known_marketplaces.json (state layer).
 *
 * @param name - The marketplace name
 * @param entry - The marketplace config
 * @param settingSource - Which settings source to write to (defaults to userSettings)
 */
export function saveMarketplaceToSettings(
  name: string,
  entry: DeclaredMarketplace,
  settingSource:
    | 'userSettings'
    | 'projectSettings'
    | 'localSettings' = 'userSettings',
): void {
  const existing = getSettingsForSource(settingSource) ?? {}
  const current = { ...existing.extraKnownMarketplaces }
  current[name] = entry
  updateSettingsForSource(settingSource, { extraKnownMarketplaces: current })
}

/**
 * Load known marketplaces configuration from disk
 *
 * Reads the configuration file at ~/.claude/plugins/known_marketplaces.json
 * which contains a mapping of marketplace names to their sources and metadata.
 *
 * Example configuration file content:
 * ```json
 * {
 *   "official-marketplace": {
 *     "source": { "source": "url", "url": "https://example.com/marketplace.json" },
 *     "installLocation": "/Users/me/.claude/plugins/marketplaces/official-marketplace.json",
 *     "lastUpdated": "2024-01-15T10:30:00.000Z"
 *   },
 *   "company-plugins": {
 *     "source": { "source": "github", "repo": "mycompany/plugins" },
 *     "installLocation": "/Users/me/.claude/plugins/marketplaces/company-plugins",
 *     "lastUpdated": "2024-01-14T15:45:00.000Z"
 *   }
 * }
 * ```
 *
 * @returns Configuration object mapping marketplace names to their metadata
 */
export async function loadKnownMarketplacesConfigRaw(
  storageV5?: unknown,
): Promise<KnownMarketplacesConfig> {
  const backend = asKnownMarketplacesStorage(storageV5)
  const registryKey =
    isHoverRestOn() && backend !== undefined
      ? knownMarketplacesRegistryKey()
      : null
  if (backend !== undefined && registryKey !== null) {
    const loaded = await backend.read([registryKey])
    if (!loaded.ok) {
      const errorMsg = `Failed to load marketplace configuration: ${errorMessage(loaded.error)}`
      logForDebugging(errorMsg, { level: 'error' })
      throw new Error(errorMsg)
    }
    const item = loaded.value.items[0]
    if (item === undefined) {
      const errorMsg =
        'Failed to load marketplace configuration: the backend returned no item for the registry key'
      logForDebugging(errorMsg, { level: 'error' })
      throw new Error(errorMsg)
    }
    if (!item.found) {
      return {}
    }
    let data: unknown
    try {
      data = jsonParse(Buffer.from(item.value ?? []).toString('utf-8'))
    } catch (error) {
      const errorMsg = `Failed to load marketplace configuration: ${errorMessage(error)}`
      logForDebugging(errorMsg, { level: 'error' })
      throw new Error(errorMsg)
    }
    const parsed = KnownMarketplacesFileSchema().safeParse(data)
    if (!parsed.success) {
      const errorMsg = `Marketplace configuration file is corrupted: ${parsed.error.issues.map(e => `${e.path.join('.')}: ${e.message}`).join(', ')}`
      logForDebugging(errorMsg, { level: 'error' })
      throw new ConfigParseError(errorMsg, getKnownMarketplacesFile(), data)
    }
    return parsed.data
  }

  const fs = getFsImplementation()
  const configFile = getKnownMarketplacesFile()

  try {
    const content = await fs.readFile(configFile, {
      encoding: 'utf-8',
    })
    const data = jsonParse(content)
    // Validate against schema
    const parsed = KnownMarketplacesFileSchema().safeParse(data)
    if (!parsed.success) {
      const errorMsg = `Marketplace configuration file is corrupted: ${parsed.error.issues.map(e => `${e.path.join('.')}: ${e.message}`).join(', ')}`
      logForDebugging(errorMsg, {
        level: 'error',
      })
      throw new ConfigParseError(errorMsg, configFile, data)
    }
    return parsed.data
  } catch (error) {
    if (isENOENT(error)) {
      return {}
    }
    // If it's already a ConfigParseError, re-throw it
    if (error instanceof ConfigParseError) {
      throw error
    }
    // For JSON parse errors or I/O errors, throw with helpful message
    const errorMsg = `Failed to load marketplace configuration: ${errorMessage(error)}`
    logForDebugging(errorMsg, {
      level: 'error',
    })
    throw new Error(errorMsg)
  }
}

export async function loadKnownMarketplacesConfig(
  storageV5?: unknown,
): Promise<KnownMarketplacesConfig> {
  const raw = await loadKnownMarketplacesConfigRaw(storageV5)
  // #1948: Hide known_marketplaces entries displaced by a managed extraKnownMarketplaces declaration
  return filterKnownMarketplacesForManagedTakeover(raw).visible
}

/**
 * Load known marketplaces config, returning {} on any error instead of throwing.
 *
 * Use this on read-only paths (plugin loading, feature checks) where a corrupted
 * config should degrade gracefully rather than crash. DO NOT use on load→mutate→save
 * paths — returning {} there would cause the save to overwrite the corrupted file
 * with just the new entry, permanently destroying the user's other entries. The
 * throwing variant preserves the file so the user can fix the corruption and recover.
 */
export async function loadKnownMarketplacesConfigSafe(
  storageV5?: unknown,
): Promise<KnownMarketplacesConfig> {
  try {
    return await loadKnownMarketplacesConfig(storageV5)
  } catch {
    // Inner function already logged via logForDebugging. Don't logError here —
    // corrupted user config isn't a Claude Code bug, shouldn't hit the error file.
    return {}
  }
}

/**
 * Save known marketplaces configuration to disk
 *
 * Writes the configuration to ~/.claude/plugins/known_marketplaces.json,
 * creating the directory structure if it doesn't exist.
 *
 * @param config - The marketplace configuration to save
 */
export async function saveKnownMarketplacesConfig(
  config: KnownMarketplacesConfig,
  storageV5?: unknown,
): Promise<void> {
  // Validate before saving
  const parsed = KnownMarketplacesFileSchema().safeParse(config)
  const configFile = getKnownMarketplacesFile()

  if (!parsed.success) {
    throw new ConfigParseError(
      `Invalid marketplace config: ${parsed.error.message}`,
      configFile,
      config,
    )
  }

  const backend = asKnownMarketplacesStorage(storageV5)
  const registryKey =
    isHoverRestOn() && backend !== undefined
      ? knownMarketplacesRegistryKey()
      : null
  if (backend !== undefined && registryKey !== null) {
    if (typeof backend.write !== 'function') {
      throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
        'Failed to save marketplace configuration: write is not available',
        'failed to save marketplace configuration (v5 backend error)',
      )
    }
    const written = await backend.write(
      registryKey,
      jsonStringify(parsed.data, null, 2),
      { mode: 438 & ~process.umask() },
    )
    if (!written.ok) {
      throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
        `Failed to save marketplace configuration: ${errorMessage(written.error)}`,
        'failed to save marketplace configuration (v5 backend error)',
      )
    }
    return
  }

  const fs = getFsImplementation()
  const dir = join(configFile, '..')
  await fs.mkdir(dir)
  writeFileSync_DEPRECATED(configFile, jsonStringify(parsed.data, null, 2), {
    encoding: 'utf-8',
    flush: true,
  })
}

/**
 * densable `TL` — per-key in-process serial queue.
 * Concurrent `run(key, fn)` for the same key chain; different keys run in parallel.
 * `drain` settles queued work (used on process exit / tests).
 */
const KEYED_SERIAL_DRAIN_MAX = 5

type KeyedSerialQueue = {
  run<T>(key: string, fn: () => Promise<T>): Promise<T>
  has(key: string): boolean
  readonly size: number
  settle(): Promise<void>
  drain(): Promise<void>
  clearForTest(): void
}

export function createKeyedSerialQueue(): KeyedSerialQueue {
  const map = new Map<string, Promise<void>>()
  return {
    run<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const next = (map.get(key) ?? Promise.resolve()).then(() => fn())
      // densable: store a never-rejecting settled promise so a failed job
      // does not poison subsequent queue entries for this key.
      const settled = next.then(
        () => {},
        () => {},
      )
      map.set(key, settled)
      void settled.then(() => {
        if (map.get(key) === settled) {
          map.delete(key)
        }
      })
      return next
    },
    has(key: string): boolean {
      return map.has(key)
    },
    get size(): number {
      return map.size
    },
    async settle(): Promise<void> {
      await Promise.all([...map.values()])
    },
    async drain(): Promise<void> {
      for (let t = 0; t < KEYED_SERIAL_DRAIN_MAX; t++) {
        const r = [...map.values()]
        if (r.length === 0) return
        await Promise.all(r)
      }
    },
    clearForTest(): void {
      map.clear()
    },
  }
}

/** densable `KKd` — process-wide queue for known_marketplaces RMW. */
export const knownMarketplacesSerialQueue = createKeyedSerialQueue()

/**
 * densable known_marketplaces lock options (`G_` call site in `ict`):
 * separate `${path}.lock`, no realpath, 5 retries 100–1000ms, compromise log.
 */
const KNOWN_MARKETPLACES_LOCK_OPTIONS = {
  realpath: false as const,
  retries: {
    retries: 5,
    minTimeout: 100,
    maxTimeout: 1000,
  },
}

/**
 * densable `yY` — release a proper-lockfile handle; warn if already released
 * or cleanup fails. No-op when release is undefined (lock never acquired).
 */
async function releaseKnownMarketplacesLock(
  release: (() => Promise<void>) | undefined,
  label: string,
): Promise<void> {
  if (!release) return
  try {
    await release()
  } catch (err) {
    let detail: string
    try {
      const code = getErrnoCode(err)
      detail =
        code === 'ERELEASED' || code === 'ENOTACQUIRED'
          ? `lock was no longer held at release (${code}); the locked section may have run without exclusivity`
          : `lock directory could not be removed and is left to go stale: ${errorMessage(err)}`
    } catch {
      detail = 'lock release rejected with a value that cannot be described'
    }
    logForDebugging(`${label}: ${detail}`, { level: 'warn' })
  }
}

/**
 * densable `ict` — atomic load→mutate→save for known_marketplaces.json.
 *
 * 1. Per-path in-process serial queue (`KKd.run`) so same-process concurrent
 *    mutators never interleave RMW.
 * 2. Cross-process proper-lockfile on `${config}.lock` (retries 5, 100–1000ms).
 * 3. If lock acquire fails (missing target file, ELOCKED exhaustion, etc.),
 *    still write (fallback) and emit `tengu_known_marketplaces_fallback_write`.
 * 4. Mutator receives fresh disk config; return `null` to skip write (no-op).
 *
 * @returns true if a write occurred, false if mutator returned null
 */
export async function updateKnownMarketplacesConfig(
  mutator: (
    config: KnownMarketplacesConfig,
  ) => KnownMarketplacesConfig | null | Promise<KnownMarketplacesConfig | null>,
  storageV5?: unknown,
): Promise<boolean> {
  const configFile = getKnownMarketplacesFile()
  return knownMarketplacesSerialQueue.run(configFile, async () => {
    const fs = getFsImplementation()
    await fs.mkdir(join(configFile, '..'))

    let release: (() => Promise<void>) | undefined
    let wroteWithoutLock = false
    try {
      release = await lockfile.lock(configFile, {
        ...KNOWN_MARKETPLACES_LOCK_OPTIONS,
        lockfilePath: `${configFile}.lock`,
        onCompromised: (err: Error) => {
          logForDebugging(`known_marketplaces.json lock compromised: ${err}`, {
            level: 'error',
          })
        },
      })
    } catch (err) {
      logForDebugging(
        `Failed to acquire known_marketplaces.json lock, writing without it: ${errorMessage(err)}`,
        { level: 'error' },
      )
      wroteWithoutLock = true
    }

    try {
      const current = await loadKnownMarketplacesConfig(storageV5)
      const next = await mutator(current)
      if (next === null) {
        return false
      }
      await saveKnownMarketplacesConfig(next, storageV5)
      if (wroteWithoutLock) {
        logEvent('tengu_known_marketplaces_fallback_write', {})
      }
      return true
    } finally {
      await releaseKnownMarketplacesLock(release, 'known_marketplaces.json')
    }
  })
}

/**
 * Register marketplaces from the read-only seed directories into the primary
 * known_marketplaces.json.
 *
 * The seed's known_marketplaces.json contains installLocation paths pointing
 * into the seed dir itself. Registering those entries into the primary JSON
 * makes them visible to all marketplace readers (getMarketplaceCacheOnly,
 * getPluginByIdCacheOnly, etc.) without any loader changes — they just follow
 * the installLocation wherever it points.
 *
 * Seed entries always win for marketplaces declared in the seed — the seed is
 * admin-managed (baked into the container image). If admin updates the seed
 * in a new image, those changes propagate on next boot. Users opt out of seed
 * plugins via `plugin disable`, not by removing the marketplace.
 *
 * With multiple seed dirs (path-delimiter-separated), first-seed-wins: a
 * marketplace name claimed by an earlier seed is skipped by later seeds.
 *
 * autoUpdate is forced to false since the seed is read-only and git-pull would
 * fail. installLocation is computed from the runtime seedDir, not trusted from
 * the seed's JSON (handles multi-stage Docker mount-path drift).
 *
 * Idempotent: second call with unchanged seed writes nothing.
 *
 * @returns true if any marketplace entries were written/changed (caller should
 *   clear caches so earlier plugin-load passes don't keep stale "marketplace
 *   not found" state)
 */
export async function registerSeedMarketplaces(
  storageV5?: unknown,
): Promise<boolean> {
  const seedDirs = getPluginSeedDirs()
  if (seedDirs.length === 0) return false

  // densable e8o: gather seed entries outside the lock, then RMW under ict.
  // First-seed-wins across this registration pass. Can't use the isEqual check
  // alone — two seeds with the same name will have different installLocations.
  const claimed = new Set<string>()
  const pending: Array<[string, KnownMarketplace]> = []

  for (const seedDir of seedDirs) {
    const seedConfig = await readSeedKnownMarketplaces(seedDir)
    if (!seedConfig) continue

    for (const [name, seedEntry] of Object.entries(seedConfig)) {
      if (claimed.has(name)) continue

      // Compute installLocation relative to THIS seedDir, not the build-time
      // path baked into the seed's JSON. Handles multi-stage Docker builds
      // where the seed is mounted at a different path than where it was built.
      const resolvedLocation = await findSeedMarketplaceLocation(seedDir, name)
      if (!resolvedLocation) {
        // Seed content missing (incomplete build) — leave primary alone, but
        // don't claim the name either: a later seed may have working content.
        logForDebugging(
          `Seed marketplace '${name}' not found under ${seedDir}/marketplaces/, skipping`,
          { level: 'warn' },
        )
        continue
      }
      claimed.add(name)

      pending.push([
        name,
        {
          source: seedEntry.source,
          installLocation: resolvedLocation,
          lastUpdated: seedEntry.lastUpdated,
          autoUpdate: false,
        },
      ])
    }
  }

  if (pending.length === 0) return false

  let changed = 0
  const wrote = await updateKnownMarketplacesConfig(primary => {
    changed = 0
    for (const [name, desired] of pending) {
      // Skip if primary already matches — idempotent no-op, no write.
      if (isEqual(primary[name], desired)) continue
      // Seed wins — admin-managed. Overwrite any existing primary entry.
      primary[name] = desired
      changed++
    }
    return changed > 0 ? primary : null
  }, storageV5)

  if (wrote && changed > 0) {
    logForDebugging(`Synced ${changed} marketplace(s) from seed dir(s)`)
    return true
  }
  return false
}

async function readSeedKnownMarketplaces(
  seedDir: string,
): Promise<KnownMarketplacesConfig | null> {
  const seedJsonPath = join(seedDir, 'known_marketplaces.json')
  try {
    const content = await getFsImplementation().readFile(seedJsonPath, {
      encoding: 'utf-8',
    })
    const parsed = KnownMarketplacesFileSchema().safeParse(jsonParse(content))
    if (!parsed.success) {
      logForDebugging(
        `Seed known_marketplaces.json invalid at ${seedDir}: ${parsed.error.message}`,
        { level: 'warn' },
      )
      return null
    }
    return parsed.data
  } catch (e) {
    if (!isENOENT(e)) {
      logForDebugging(
        `Failed to read seed known_marketplaces.json at ${seedDir}: ${e}`,
        { level: 'warn' },
      )
    }
    return null
  }
}

/**
 * Locate a marketplace in the seed directory by name.
 *
 * Probes the canonical locations under seedDir/marketplaces/ rather than
 * trusting the seed's stored installLocation (which may have a stale absolute
 * path from a different build-time mount point).
 *
 * @returns Readable location, or null if neither format exists/validates
 */
async function findSeedMarketplaceLocation(
  seedDir: string,
  name: string,
): Promise<string | null> {
  const dirCandidate = join(seedDir, 'marketplaces', name)
  const jsonCandidate = join(seedDir, 'marketplaces', `${name}.json`)
  for (const candidate of [dirCandidate, jsonCandidate]) {
    try {
      await readCachedMarketplace(candidate)
      return candidate
    } catch {
      // Try next candidate
    }
  }
  return null
}

/**
 * Set the autoUpdate flag for a marketplace
 *
 * When autoUpdate is enabled, the marketplace and its installed plugins
 * will be automatically updated on startup.
 *
 * @param name - The name of the marketplace to update
 * @param autoUpdate - Whether to enable auto-update
 * @throws If marketplace not found
 */
export async function setMarketplaceAutoUpdate(
  name: string,
  autoUpdate: boolean,
): Promise<void> {
  // densable ict RMW for autoUpdate flag (null mutator = no-op / not found handled).
  let availableKeys: string[] = []
  const wrote = await updateKnownMarketplacesConfig(config => {
    availableKeys = Object.keys(config)
    const entry = getOwnMarketplaceEntry(config, name)

    if (!entry) {
      throw new Error(
        `Marketplace '${name}' not found. Available marketplaces: ${availableKeys.join(', ')}`,
      )
    }

    // Seed-managed marketplaces always have autoUpdate: false (read-only, git-pull
    // would fail). Toggle appears to work but registerSeedMarketplaces overwrites
    // it on next startup. Error with guidance instead of silent revert.
    const seedDir = seedDirFor(entry.installLocation)
    if (seedDir) {
      throw new Error(
        `Marketplace '${name}' is seed-managed (${seedDir}) and ` +
          `auto-update is always disabled for seed content. ` +
          `To update: ask your admin to update the seed.`,
      )
    }

    // Only update if the value is actually changing
    if (entry.autoUpdate === autoUpdate) {
      return null
    }

    config[name] = {
      ...entry,
      autoUpdate,
    }
    return config
  })

  if (!wrote) {
    // No-op path (value already set) still succeeds.
    return
  }

  // Also update intent in settings if declared there — write to the SAME
  // source that declared it to avoid creating duplicates at wrong scope
  const declaringSource = getMarketplaceDeclaringSource(name)
  if (declaringSource) {
    const declared =
      getSettingsForSource(declaringSource)?.extraKnownMarketplaces?.[name]
    if (declared) {
      saveMarketplaceToSettings(
        name,
        { source: declared.source, autoUpdate },
        declaringSource,
      )
    }
  }

  logForDebugging(`Set autoUpdate=${autoUpdate} for marketplace: ${name}`)
}

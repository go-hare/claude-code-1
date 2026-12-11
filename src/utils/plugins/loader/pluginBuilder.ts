/**
 * Plugin component assembly from a plugin directory: manifest, hooks,
 * monitors, settings, commands/agents/skills/output-styles/MCP/LSP paths.
 */

import type { HookMatcher } from '../../../schemas/hooks.js'
import type {
  LoadedPlugin,
  PluginComponent,
  PluginError,
  PluginManifest,
  PluginWarning,
} from '../../../types/plugin.js'
import { logForDebugging } from '../../debug.js'
import { errorMessage, isFsInaccessible, toError } from '../../errors.js'
import { pathExists } from '../../file.js'
import { lazySchema } from '../../lazySchema.js'
import { logError } from '../../log.js'
import { type HooksSettings, SettingsSchema } from '../../settings/types.js'
import { jsonParse } from '../../slowOperations.js'
import { substitutePluginSubagentStatusLine } from '../../subagentStatusLine.js'
import {
  applyPluginCommandSources,
  resolveCommandPathWithinPlugin,
} from '../pluginCommandPaths.js'
import {
  collectUnknownPluginHooksJsonKeyWarnings,
  PluginHooksSchema,
  type PluginMonitorConfig,
  PluginMonitorsArraySchema,
} from '../schemas.js'
import { folderShadowedByManifestWarnings } from '../zpfLoad.js'
import { readdir, readFile, realpath } from 'fs/promises'
import { join, relative, resolve, sep } from 'path'
import {
  formatManifestFieldIgnoredMessage,
  isRecord,
  loadPluginManifestWithDiagnostics,
} from './manifest.js'

/**
 * Loads and validates plugin hooks configuration from a JSON file.
 * IMPORTANT: Only call this when the hooks file is expected to exist.
 *
 * @param hooksConfigPath - Full path to the hooks.json file
 * @param pluginName - Plugin name for error messages
 * @returns Validated HooksSettings
 * @throws Error if file doesn't exist or is invalid
 */
async function loadPluginHooks(
  hooksConfigPath: string,
  pluginName: string,
): Promise<HooksSettings> {
  if (!(await pathExists(hooksConfigPath))) {
    throw new Error(
      `Hooks file not found at ${hooksConfigPath} for plugin ${pluginName}. If the manifest declares hooks, the file must exist.`,
    )
  }

  const content = await readFile(hooksConfigPath, { encoding: 'utf-8' })
  const rawHooksConfig = jsonParse(content)

  // The hooks.json file has a wrapper structure with description and hooks
  // Use PluginHooksSchema to validate and extract the hooks property
  const validatedPluginHooks = PluginHooksSchema().parse(rawHooksConfig)
  for (const message of collectUnknownPluginHooksJsonKeyWarnings(
    rawHooksConfig,
  )) {
    logForDebugging(`Plugin ${pluginName}: ${message} (${hooksConfigPath})`, {
      level: 'warn',
    })
  }

  return (validatedPluginHooks.hooks ?? {}) as HooksSettings
}

/**
 * Validate a list of plugin component relative paths by checking existence in parallel.
 *
 * This helper parallelizes the pathExists checks (the expensive async part) while
 * preserving deterministic error/log ordering by iterating results sequentially.
 *
 * Introduced to fix a perf regression from the sync→async fs migration: sequential
 * `for { await pathExists }` loops add ~1-5ms of event-loop overhead per iteration.
 * With many plugins × several component types, this compounds to hundreds of ms.
 *
 * @param relPaths - Relative paths from the manifest/marketplace entry to validate
 * @param pluginPath - Plugin root directory to resolve relative paths against
 * @param pluginName - Plugin name for error messages
 * @param source - Source identifier for PluginError records
 * @param component - Which component these paths belong to (for error records)
 * @param componentLabel - Human-readable label for log messages (e.g. "Agent", "Skill")
 * @param contextLabel - Where the path came from, for log messages
 *   (e.g. "specified in manifest but", "from marketplace entry")
 * @param errors - Error array to push path-not-found errors into (mutated)
 * @returns Array of full paths that exist on disk, in original order
 */
export async function validatePluginPaths(
  relPaths: string[],
  pluginPath: string,
  pluginName: string,
  source: string,
  component: PluginComponent,
  componentLabel: string,
  contextLabel: string,
  errors: PluginError[],
): Promise<string[]> {
  // Parallelize the async pathExists checks
  const checks = await Promise.all(
    relPaths.map(async relPath => {
      const fullPath = join(pluginPath, relPath)
      return { relPath, fullPath, exists: await pathExists(fullPath) }
    }),
  )
  // Process results in original order to keep error/log ordering deterministic
  const validPaths: string[] = []
  for (const { relPath, fullPath, exists } of checks) {
    if (exists) {
      validPaths.push(fullPath)
    } else {
      logForDebugging(
        `${componentLabel} path ${relPath} ${contextLabel} not found at ${fullPath} for ${pluginName}`,
        { level: 'warn' },
      )
      logError(
        new Error(
          `Plugin component file not found: ${fullPath} for ${pluginName}`,
        ),
      )
      errors.push({
        type: 'path-not-found',
        source,
        plugin: pluginName,
        path: fullPath,
        component,
      })
    }
  }
  return validPaths
}

/**
 * Creates a LoadedPlugin object from a plugin directory path.
 *
 * This is the central function that assembles a complete plugin representation
 * by scanning the plugin directory structure and loading all components.
 * It handles both fully-featured plugins with manifests and minimal plugins
 * with just commands or agents directories.
 *
 * Directory structure it looks for:
 * ```
 * plugin-directory/
 * ├── plugin.json          # Optional: Plugin manifest
 * ├── commands/            # Optional: Custom slash commands
 * │   ├── build.md         # /build command
 * │   └── test.md          # /test command
 * ├── agents/              # Optional: Custom AI agents
 * │   ├── reviewer.md      # Code review agent
 * │   └── optimizer.md     # Performance optimization agent
 * └── hooks/               # Optional: Hook configurations
 *     └── hooks.json       # Hook definitions
 * ```
 *
 * Component detection:
 * - Manifest: Loaded from plugin.json if present, otherwise creates default
 * - Commands: Sets commandsPath if commands/ directory exists
 * - Agents: Sets agentsPath if agents/ directory exists
 * - Hooks: Loads from hooks/hooks.json if present
 *
 * The function is tolerant of missing components - a plugin can have
 * any combination of the above directories/files. Missing component files
 * are reported as errors but don't prevent plugin loading.
 *
 * @param pluginPath - Absolute path to the plugin directory
 * @param source - Source identifier (e.g., "git:repo", ".claude-plugin/my-plugin")
 * @param enabled - Initial enabled state (may be overridden by settings)
 * @param fallbackName - Name to use if manifest doesn't specify one
 * @param strict - When true, adds errors for duplicate hook files (default: true)
 * @returns Object containing the LoadedPlugin and any errors encountered
 */
/**
 * #240 (2.1.341): Per-load-pass asset & directory cache that replaces redundant
 * per-plugin synchronous/repeated `stat`/`pathExists` syscalls with a single
 * `readdir` per plugin root (especially impactful on Windows NTFS).
 */
export type PluginLoadFastCache = {
  pluginAssetCache: Map<string, Set<string> | null>
  marketplaceTree: Map<string, boolean>
  pluginCache: Map<string, LoadedPlugin>
  marketplaceCache: Map<string, unknown>
  skipScopeStats?: boolean
  skipKeyStats?: boolean
}

export function createPluginLoadFastCache(options?: {
  skipScopeStats?: boolean
  skipKeyStats?: boolean
}): PluginLoadFastCache {
  return {
    pluginAssetCache: new Map(),
    marketplaceTree: new Map(),
    pluginCache: new Map(),
    marketplaceCache: new Map(),
    skipScopeStats: options?.skipScopeStats ?? true,
    skipKeyStats: options?.skipKeyStats ?? true,
  }
}

async function listPluginTopLevelEntries(
  pluginPath: string,
  fastCache?: PluginLoadFastCache,
): Promise<Set<string> | null> {
  if (fastCache?.pluginAssetCache.has(pluginPath)) {
    return fastCache.pluginAssetCache.get(pluginPath) ?? null
  }
  try {
    const entries = await readdir(pluginPath)
    const set = new Set(entries)
    fastCache?.pluginAssetCache.set(pluginPath, set)
    return set
  } catch {
    fastCache?.pluginAssetCache.set(pluginPath, null)
    return null
  }
}

export async function createPluginFromPath(
  pluginPath: string,
  source: string,
  enabled: boolean,
  fallbackName: string,
  strict = true,
  fastCache?: PluginLoadFastCache,
): Promise<{
  plugin: LoadedPlugin
  errors: PluginError[]
  warnings: PluginWarning[]
}> {
  const errors: PluginError[] = []
  const warnings: PluginWarning[] = []

  // #240 (2.1.341): Single `readdir(pluginPath)` replaces 6 separate `pathExists`
  // stat syscalls per plugin (major speedup on Windows with many plugins).
  const topLevelEntries = await listPluginTopLevelEntries(pluginPath, fastCache)

  // Step 1: Load or create the plugin manifest
  // This provides metadata about the plugin (name, version, etc.)
  const manifestPath = join(pluginPath, '.claude-plugin', 'plugin.json')
  const { manifest, ignoredFields } = await loadPluginManifestWithDiagnostics(
    manifestPath,
    fallbackName,
    source,
  )
  if (ignoredFields.length > 0) {
    warnings.push({
      type: 'manifest-field-ignored',
      source,
      plugin: manifest.name,
      manifestFields: ignoredFields,
      warning: formatManifestFieldIgnoredMessage(ignoredFields),
    })
  }

  // Step 2: Create the base plugin object
  // Start with required fields from manifest and parameters
  const plugin: LoadedPlugin = {
    name: manifest.name, // Use name from manifest (or fallback)
    manifest, // Store full manifest for later use
    path: pluginPath, // Absolute path to plugin directory
    source, // Source identifier (e.g., "git:repo" or ".claude-plugin/name")
    repository: source, // For backward compatibility with Plugin Repository
    enabled, // Current enabled state
  }

  // Step 3: Auto-detect optional directories using cached single readdir when available
  // densable JAi: always probe folders, then auto-assign only when the
  // manifest does not set the field (`b=!l.commands&&p`).
  const [
    commandsDirExists,
    agentsDirExists,
    skillsDirExists,
    outputStylesDirExists,
    themesDirExists,
    workflowsDirExists,
  ] =
    topLevelEntries !== null
      ? [
          topLevelEntries.has('commands'),
          topLevelEntries.has('agents'),
          topLevelEntries.has('skills'),
          topLevelEntries.has('output-styles'),
          topLevelEntries.has('themes'),
          topLevelEntries.has('workflows'),
        ]
      : await Promise.all([
          pathExists(join(pluginPath, 'commands')),
          pathExists(join(pluginPath, 'agents')),
          pathExists(join(pluginPath, 'skills')),
          pathExists(join(pluginPath, 'output-styles')),
          pathExists(join(pluginPath, 'themes')),
          pathExists(join(pluginPath, 'workflows')),
        ])
  warnings.push(
    ...folderShadowedByManifestWarnings(
      pluginPath,
      source,
      manifest.name,
      manifest,
      {
        commands: commandsDirExists,
        agents: agentsDirExists,
        outputStyles: outputStylesDirExists,
        themes: themesDirExists,
        workflows: workflowsDirExists,
      },
    ),
  )

  const commandsPath = join(pluginPath, 'commands')
  if (!manifest.commands && commandsDirExists) {
    plugin.commandsPath = commandsPath
  }

  // Step 3a: densable VHt — manifest command sources
  if (manifest.commands) {
    await applyPluginCommandSources(plugin, manifest.commands, {
      pluginPath,
      pluginName: manifest.name,
      errorSource: source,
      mode: 'replace',
      origin: 'manifest',
      resolvePath: resolveCommandPathWithinPlugin,
      registerInlineContent: true,
      errors,
    })
  }

  // Step 4: Register agents directory if detected
  const agentsPath = join(pluginPath, 'agents')
  if (!manifest.agents && agentsDirExists) {
    plugin.agentsPath = agentsPath
  }

  // Step 4a: Process additional agent paths from manifest
  if (manifest.agents) {
    const agentPaths = Array.isArray(manifest.agents)
      ? manifest.agents
      : [manifest.agents]

    const validPaths = await validatePluginPaths(
      agentPaths,
      pluginPath,
      manifest.name,
      source,
      'agents',
      'Agent',
      'specified in manifest but',
      errors,
    )

    if (validPaths.length > 0) {
      plugin.agentsPaths = validPaths
    }
  }

  // Step 4b: Register skills directory if detected
  const skillsPath = join(pluginPath, 'skills')
  if (!manifest.skills && skillsDirExists) {
    plugin.skillsPath = skillsPath
  }

  // Step 4c: Process additional skill paths from manifest
  if (manifest.skills) {
    const skillPaths = Array.isArray(manifest.skills)
      ? manifest.skills
      : [manifest.skills]

    const validPaths = await validatePluginPaths(
      skillPaths,
      pluginPath,
      manifest.name,
      source,
      'skills',
      'Skill',
      'specified in manifest but',
      errors,
    )

    if (validPaths.length > 0) {
      plugin.skillsPaths = validPaths
    }
  }

  // Step 4d: Register output-styles directory if detected
  const outputStylesPath = join(pluginPath, 'output-styles')
  if (!manifest.outputStyles && outputStylesDirExists) {
    plugin.outputStylesPath = outputStylesPath
  }

  // Step 4e: Process additional output style paths from manifest
  if (manifest.outputStyles) {
    const outputStylePaths = Array.isArray(manifest.outputStyles)
      ? manifest.outputStyles
      : [manifest.outputStyles]

    const validPaths = await validatePluginPaths(
      outputStylePaths,
      pluginPath,
      manifest.name,
      source,
      'output-styles',
      'Output style',
      'specified in manifest but',
      errors,
    )

    if (validPaths.length > 0) {
      plugin.outputStylesPaths = validPaths
    }
  }

  // Step 5: Load hooks configuration
  let mergedHooks: HooksSettings | undefined
  const loadedHookPaths = new Set<string>() // Track loaded hook files

  // Load from standard hooks/hooks.json if it exists
  const standardHooksPath = join(pluginPath, 'hooks', 'hooks.json')
  if (await pathExists(standardHooksPath)) {
    try {
      mergedHooks = await loadPluginHooks(standardHooksPath, manifest.name)
      // Track the normalized path to prevent duplicate loading
      try {
        loadedHookPaths.add(await realpath(standardHooksPath))
      } catch {
        // If realpathSync fails, use original path
        loadedHookPaths.add(standardHooksPath)
      }
      logForDebugging(
        `Loaded hooks from standard location for plugin ${manifest.name}: ${standardHooksPath}`,
      )
    } catch (error) {
      const errorMsg = errorMessage(error)
      logForDebugging(
        `Failed to load hooks for ${manifest.name}: ${errorMsg}`,
        {
          level: 'error',
        },
      )
      logError(toError(error))
      errors.push({
        type: 'hook-load-failed',
        source,
        plugin: manifest.name,
        hookPath: standardHooksPath,
        reason: errorMsg,
      })
    }
  }

  // Load and merge hooks from manifest.hooks if specified
  if (manifest.hooks) {
    const manifestHooksArray = Array.isArray(manifest.hooks)
      ? manifest.hooks
      : [manifest.hooks]

    for (const hookSpec of manifestHooksArray) {
      if (typeof hookSpec === 'string') {
        // Path to additional hooks file
        const hookFilePath = join(pluginPath, hookSpec)
        if (!(await pathExists(hookFilePath))) {
          logForDebugging(
            `Hooks file ${hookSpec} specified in manifest but not found at ${hookFilePath} for ${manifest.name}`,
            { level: 'error' },
          )
          logError(
            new Error(
              `Plugin component file not found: ${hookFilePath} for ${manifest.name}`,
            ),
          )
          errors.push({
            type: 'path-not-found',
            source,
            plugin: manifest.name,
            path: hookFilePath,
            component: 'hooks',
          })
          continue
        }

        // Check if this path resolves to an already-loaded hooks file
        let normalizedPath: string
        try {
          normalizedPath = await realpath(hookFilePath)
        } catch {
          // If realpathSync fails, use original path
          normalizedPath = hookFilePath
        }

        if (loadedHookPaths.has(normalizedPath)) {
          logForDebugging(
            `Skipping duplicate hooks file for plugin ${manifest.name}: ${hookSpec} ` +
              `(resolves to already-loaded file: ${normalizedPath})`,
          )
          if (strict) {
            const errorMsg = `Duplicate hooks file detected: ${hookSpec} resolves to already-loaded file ${normalizedPath}. The standard hooks/hooks.json is loaded automatically, so manifest.hooks should only reference additional hook files.`
            logError(new Error(errorMsg))
            errors.push({
              type: 'hook-load-failed',
              source,
              plugin: manifest.name,
              hookPath: hookFilePath,
              reason: errorMsg,
            })
          }
          continue
        }

        try {
          const additionalHooks = await loadPluginHooks(
            hookFilePath,
            manifest.name,
          )
          try {
            mergedHooks = mergeHooksSettings(mergedHooks, additionalHooks)
            loadedHookPaths.add(normalizedPath)
            logForDebugging(
              `Loaded and merged hooks from manifest for plugin ${manifest.name}: ${hookSpec}`,
            )
          } catch (mergeError) {
            const mergeErrorMsg = errorMessage(mergeError)
            logForDebugging(
              `Failed to merge hooks from ${hookSpec} for ${manifest.name}: ${mergeErrorMsg}`,
              { level: 'error' },
            )
            logError(toError(mergeError))
            errors.push({
              type: 'hook-load-failed',
              source,
              plugin: manifest.name,
              hookPath: hookFilePath,
              reason: `Failed to merge: ${mergeErrorMsg}`,
            })
          }
        } catch (error) {
          const errorMsg = errorMessage(error)
          logForDebugging(
            `Failed to load hooks from ${hookSpec} for ${manifest.name}: ${errorMsg}`,
            { level: 'error' },
          )
          logError(toError(error))
          errors.push({
            type: 'hook-load-failed',
            source,
            plugin: manifest.name,
            hookPath: hookFilePath,
            reason: errorMsg,
          })
        }
      } else if (typeof hookSpec === 'object') {
        // Inline hooks
        mergedHooks = mergeHooksSettings(mergedHooks, hookSpec as HooksSettings)
      }
    }
  }

  if (mergedHooks) {
    plugin.hooksConfig = mergedHooks
  }

  // Step 5b: Load plugin monitors (monitors/monitors.json or manifest.monitors)
  const pluginMonitors = await loadPluginMonitors(
    pluginPath,
    manifest,
    source,
    errors,
  )
  if (pluginMonitors) {
    plugin.monitors = pluginMonitors
  }

  // Step 6: Load plugin settings
  // Settings can come from settings.json in the plugin directory or from manifest.settings
  // Only allowlisted keys are kept (agent, subagentStatusLine)
  const pluginSettings = await loadPluginSettings(pluginPath, manifest, source)
  if (pluginSettings) {
    plugin.settings = pluginSettings
  }

  return { plugin, errors, warnings }
}

/**
 * Official Lli (#1197) — load plugin monitors from `manifest.experimental?.monitors`,
 * `manifest.monitors` (inline array or relative path), or default `monitors/monitors.json`.
 */
export async function loadPluginMonitors(
  pluginPath: string,
  manifest: PluginManifest,
  source: string,
  errors: PluginError[],
): Promise<PluginMonitorConfig[] | undefined> {
  const spec = manifest.experimental?.monitors ?? manifest.monitors
  let monitorsPath: string | undefined

  if (spec === undefined) {
    const defaultPath = join(pluginPath, 'monitors', 'monitors.json')
    if (await pathExists(defaultPath)) {
      monitorsPath = defaultPath
    }
  } else if (typeof spec === 'string') {
    const base = resolve(pluginPath)
    const full = resolve(base, spec)
    const rel = relative(base, full)
    if (rel === '..' || rel.startsWith(`..${sep}`) || resolve(rel) === rel) {
      errors.push({
        type: 'path-traversal',
        source,
        plugin: manifest.name,
        path: spec,
        component: 'monitors',
      })
      return undefined
    }
    monitorsPath = full
  } else {
    return spec
  }

  if (monitorsPath === undefined) {
    return undefined
  }

  try {
    const raw = await readFile(monitorsPath, { encoding: 'utf-8' })
    return PluginMonitorsArraySchema().parse(jsonParse(raw))
  } catch (err) {
    const reason = errorMessage(err)
    logForDebugging(
      `Failed to load monitors for ${manifest.name} from ${monitorsPath}: ${reason}`,
      { level: 'error' },
    )
    errors.push({
      type: 'component-load-failed',
      source,
      plugin: manifest.name,
      component: 'monitors',
      path: monitorsPath,
      reason,
    })
    return undefined
  }
}

/**
 * Schema derived from SettingsSchema that only keeps keys plugins are allowed to set.
 * Uses .strip() so unknown keys are silently removed during parsing.
 */
const PluginSettingsSchema = lazySchema(() =>
  SettingsSchema()
    .pick({
      agent: true,
      subagentStatusLine: true,
    })
    .strip(),
)

/**
 * Parse raw settings through PluginSettingsSchema, returning only allowlisted keys.
 * Returns undefined if parsing fails or all keys are filtered out.
 */
function parsePluginSettings(
  raw: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const result = PluginSettingsSchema().safeParse(raw)
  if (!result.success) {
    return undefined
  }
  const data = result.data
  if (Object.keys(data).length === 0) {
    return undefined
  }
  return data
}

/**
 * Load plugin settings from settings.json file or manifest.settings.
 * settings.json takes priority over manifest.settings when both exist.
 * Only allowlisted keys are included in the result.
 */
async function loadPluginSettings(
  pluginPath: string,
  manifest: PluginManifest,
  source?: string,
): Promise<Record<string, unknown> | undefined> {
  // Try loading settings.json from the plugin directory
  const settingsJsonPath = join(pluginPath, 'settings.json')
  try {
    const content = await readFile(settingsJsonPath, { encoding: 'utf-8' })
    const parsed = jsonParse(content)
    if (isRecord(parsed)) {
      const filtered = parsePluginSettings(parsed)
      if (filtered) {
        logForDebugging(
          `Loaded settings from settings.json for plugin ${manifest.name}`,
        )
        return substitutePluginSubagentStatusLine(filtered, {
          path: pluginPath,
          source,
        })
      }
    }
  } catch (e: unknown) {
    // Missing/inaccessible is expected - settings.json is optional
    if (!isFsInaccessible(e)) {
      logForDebugging(
        `Failed to parse settings.json for plugin ${manifest.name}: ${e}`,
        { level: 'warn' },
      )
    }
  }

  // Fall back to manifest.settings
  if (manifest.settings) {
    const filtered = parsePluginSettings(
      manifest.settings as Record<string, unknown>,
    )
    if (filtered) {
      logForDebugging(
        `Loaded settings from manifest for plugin ${manifest.name}`,
      )
      return substitutePluginSubagentStatusLine(filtered, {
        path: pluginPath,
        source,
      })
    }
  }

  return undefined
}

/**
 * Merge two HooksSettings objects
 */
function mergeHooksSettings(
  base: HooksSettings | undefined,
  additional: HooksSettings,
): HooksSettings {
  if (!base) {
    return additional
  }

  const merged = { ...base }

  for (const [event, matchers] of Object.entries(additional) as [
    string,
    HookMatcher[],
  ][]) {
    if (!merged[event as keyof HooksSettings]) {
      merged[event as keyof HooksSettings] = matchers
    } else {
      // Merge matchers for this event
      const existing = ((merged[event as keyof HooksSettings] as unknown) ??
        []) as HookMatcher[]
      merged[event as keyof HooksSettings] = [...existing, ...matchers]
    }
  }

  return merged
}

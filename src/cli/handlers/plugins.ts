/**
 * Plugin and marketplace subcommand handlers — extracted from main.tsx for lazy loading.
 * These are dynamically imported only when `claude plugin *` or `claude plugin marketplace *` runs.
 */
/* eslint-disable custom-rules/no-process-exit -- CLI subcommand handlers intentionally exit */
import figures from 'figures'
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'fs/promises'
import { basename, dirname, join, resolve, sep } from 'path'
import { setUseCoworkPlugins } from '../../bootstrap/state.js'
import {
  type BuiltinPluginOrgLock,
  builtinListingOf,
  getBuiltinPluginDisplayName,
  getBuiltinPluginOrgLock,
  isBuiltinPluginsInitialized,
} from '../../plugins/builtinPlugins.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
  logEvent,
} from '../../services/analytics/index.js'
import {
  disableAllPlugins,
  disablePlugin,
  enablePlugin,
  installPlugin,
  uninstallPlugin,
  updatePluginCli,
  VALID_INSTALLABLE_SCOPES,
  VALID_UPDATE_SCOPES,
} from '../../services/plugins/pluginCliCommands.js'
import {
  type BuiltinPluginCategory,
  getPluginErrorMessage,
  getPluginWarningHint,
  getPluginWarningMessage,
  type LoadedPlugin,
} from '../../types/plugin.js'
import { parseFrontmatter } from '../../utils/frontmatterParser.js'
import { errorMessage } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { clearAllCaches } from '../../utils/plugins/cacheUtils.js'
import { getInstallCounts } from '../../utils/plugins/installCounts.js'
import {
  isPluginInstalled,
  loadInstalledPluginsV2,
} from '../../utils/plugins/installedPluginsManager.js'
import {
  createPluginId,
  listSetAsidePluginData,
  listSetAsidePluginIds,
  loadMarketplacesWithGracefulDegradation,
  restoreSetAsidePluginOptionsAndSecrets,
  type SetAsideRestoreResult,
} from '../../utils/plugins/marketplaceHelpers.js'
import {
  addMarketplaceSource,
  loadKnownMarketplacesConfig,
  loadKnownMarketplacesConfigSafe,
  refreshAllMarketplaces,
  refreshMarketplace,
  removeMarketplaceSource,
  saveMarketplaceToSettings,
  settingsSourceFromMarketplaceScope,
} from '../../utils/plugins/marketplaceManager.js'
import { getPluginsDirectory } from '../../utils/plugins/pluginDirectories.js'
import { getSyncedPluginsRoot } from '../../utils/plugins/syncedPluginHydrate.js'
import { getPinnedStorageV5 } from '../../utils/storageV5/index.js'
import { loadPluginMcpServers } from '../../utils/plugins/mcpPluginIntegration.js'
import {
  getOrgBlockedPluginRefusal,
  isPluginRequiredByOrganization,
  resolvePluginEnabled,
} from '../../utils/plugins/pluginPolicy.js'
import { classifyPluginLoadStatus } from '../../utils/plugins/activateAfterInstall.js'
import { parseMarketplaceInput } from '../../utils/plugins/parseMarketplaceInput.js'
import {
  parsePluginIdentifier,
  scopeToSettingSource,
  SYNCED_MARKETPLACE_NAME,
} from '../../utils/plugins/pluginIdentifier.js'
import {
  loadAllPlugins,
  MANIFEST_FIELD_IGNORED_HINT,
} from '../../utils/plugins/pluginLoader.js'
import type { PluginSource } from '../../utils/plugins/schemas.js'
import {
  type PluginRunsSummary,
  type ValidationResult,
  collectPluginRunsSummary,
  collectReadmeInstallAdvice,
  formatPluginRunsLines,
  formatReadmeInstallAdvice,
  pluginValidationOutcome,
  validateManifest,
  validatePluginContents,
  validatePluginManifest,
} from '../../utils/plugins/validatePlugin.js'
import { Io, re } from '../../utils/plugins/escapeSafeText.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { plural, truncateCodeUnitsSafe } from '../../utils/stringUtils.js'
import { isEqual } from 'lodash-es'
import { isBareMode } from '../../utils/envUtils.js'
import { logForDebugging } from '../../utils/debug.js'
import { getDisplayPath } from '../../utils/file.js'
import {
  drainSettingsWrites,
  getSettingsFilePathForSource,
  getSettingsWithErrors,
  projectSettingsAliasesUserSettings,
} from '../../utils/settings/settings.js'
import { waitForHeldOAuthRefresh } from '../../utils/gracefulShutdown.js'
import { cliError, cliOk } from '../exit.js'
import {
  formatCliActionSuccess,
  formatCliDetail,
  formatCliError,
  formatCliInactive,
  formatCliSuccess,
  formatCliWarning,
} from '../cliStatusMarkers.js'

/** #902 / #1626: await queued settings writes and held OAuth refresh before exiting. */
async function drainAndExit(code: number): Promise<never> {
  await drainSettingsWrites().catch(() => {})
  await waitForHeldOAuthRefresh(code).catch(() => {})
  process.exit(code)
  return undefined as never
}

async function cliOkDrained(msg?: string): Promise<never> {
  await drainSettingsWrites().catch(() => {})
  return cliOk(msg)
}

async function cliErrorDrained(msg?: string): Promise<never> {
  await drainSettingsWrites().catch(() => {})
  return cliError(msg)
}

/** densable CLI `U`/`ke` — human plugin/marketplace lines go through `re`. */
function printCli(line: string): void {
  console.log(re(line))
}

// Re-export for main.tsx to reference in option definitions
export { VALID_INSTALLABLE_SCOPES, VALID_UPDATE_SCOPES }

/**
 * Gold `u9o` (#346) — warn when the settings file written by a plugin or
 * marketplace CLI command does not load due to syntax/validation errors.
 */
export function getSettingsFileLoadWarning(
  scope: string | undefined,
): string | null {
  try {
    if (scope === undefined || scope === 'managed') return null
    const source = scopeToSettingSource(scope as 'user' | 'project' | 'local')
    const filePath = getSettingsFilePathForSource(source)
    if (
      filePath === undefined ||
      (source === 'userSettings' &&
        basename(filePath) === 'cowork_settings.json')
    ) {
      return null
    }
    if (
      (isBareMode() &&
        (source === 'projectSettings' || source === 'localSettings')) ||
      (source !== 'userSettings' && projectSettingsAliasesUserSettings())
    ) {
      return null
    }
    const errors = getSettingsWithErrors().errors.filter(
      e => e.file === filePath && e.severity !== 'warning',
    )
    const first = errors[0]
    if (first === undefined) return null
    const extraCount = errors.length - 1
    const isUnreadable =
      ('errorClass' in first &&
        (first as { errorClass?: string }).errorClass === 'unreadable') ||
      first.message.toLowerCase().includes('could not be read')
    const reason =
      first.path !== ''
        ? `its "${truncateCodeUnitsSafe(first.path, 80)}" ${extraCount > 0 ? `and ${extraCount} other ${plural(extraCount, 'value')} are` : 'is'} not valid`
        : isUnreadable
          ? 'it could not be read'
          : 'it is not a JSON object'
    return `${getDisplayPath(filePath)} does not load (${reason}), so Claude Code ignores the whole file, including anything this command wrote there. Fix the file, then run this command again if its change is missing. If a newer Claude Code wrote the file, update Claude Code instead.`
  } catch (err) {
    logForDebugging(
      `settings file check after a plugin command skipped: ${errorMessage(err)}`,
      { level: 'warn' },
    )
    return null
  }
}

/**
 * Gold `$or` (#346) — append the settings-load warning when present.
 */
export function appendSettingsLoadWarning(
  message: string,
  scope: string | undefined,
): string {
  const warning = getSettingsFileLoadWarning(scope)
  return warning === null ? message : `${message}\n${formatCliWarning(warning)}`
}

/**
 * Helper function to handle marketplace command errors consistently.
 */
export function handleMarketplaceError(error: unknown, action: string): never {
  logError(error)
  cliError(Io(formatCliError(`Failed to ${action}: ${errorMessage(error)}`)))
}

function printValidationResult(result: ValidationResult): void {
  if (result.errors.length > 0) {
    printCli(
      `${formatCliError(`Found ${result.errors.length} ${plural(result.errors.length, 'error')}:`)}\n`,
    )
    result.errors.forEach(error => {
      printCli(formatCliDetail(`${error.path}: ${error.message}`))
    })
    printCli('')
  }
  if (result.warnings.length > 0) {
    printCli(
      `${formatCliWarning(`Found ${result.warnings.length} ${plural(result.warnings.length, 'warning')}:`)}\n`,
    )
    result.warnings.forEach(warning => {
      printCli(formatCliDetail(`${warning.path}: ${warning.message}`))
    })
    printCli('')
  }
  if (result.notes !== undefined && result.notes.length > 0) {
    result.notes.forEach(note => {
      printCli(formatCliDetail(note))
    })
    printCli('')
  }
}

export function serializeValidationReport(
  results: ValidationResult[],
  options: { success: boolean; strict: boolean; runs?: PluginRunsSummary },
): Record<string, unknown> {
  return {
    success: options.success,
    strict: options.strict,
    ...(options.runs !== undefined ? { runs: options.runs } : {}),
    results: results.map(r => ({
      filePath: r.filePath,
      fileType: r.fileType,
      success: r.success,
      errors: r.errors,
      warnings: r.warnings,
      ...(r.notes !== undefined && r.notes.length > 0
        ? { notes: r.notes }
        : {}),
      ...(r.modules !== undefined && r.modules.length > 0
        ? {
            modules: r.modules.map(m => ({
              module: m.module,
              registers: m.registers,
              ...(m.mayTakePromptEnter ? { mayTakePromptEnter: true } : {}),
            })),
          }
        : {}),
    })),
  }
}

// plugin validate
export async function pluginValidateHandler(
  manifestPath: string,
  options: {
    cowork?: boolean
    json?: boolean
    strict?: boolean
    profile?: string
  },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  const strict = options.strict === true
  try {
    const result = await validateManifest(manifestPath)
    let contentResults: ValidationResult[] = []
    const manifestDir = dirname(result.filePath)
    const marketplaceRoot = dirname(manifestDir)
    if (basename(manifestDir) === '.claude-plugin') {
      if (result.fileType === 'plugin') {
        contentResults = await validatePluginContents(marketplaceRoot)
      } else if (resolve(manifestPath) === marketplaceRoot) {
        // densable dkt: marketplace-primary directory still validates
        // sibling plugin.json; a clean plugin.json is omitted from extras.
        const sibling = await validatePluginManifest(
          join(manifestDir, 'plugin.json'),
        )
        if (sibling.errors[0]?.code !== 'ENOENT') {
          const dirty =
            sibling.errors.length > 0 ||
            sibling.warnings.length > 0 ||
            (sibling.notes?.length ?? 0) > 0
          contentResults = [
            ...(dirty ? [sibling] : []),
            ...(await validatePluginContents(marketplaceRoot)),
          ]
        }
      }
    } else if (result.errors[0]?.code === 'NO_MANIFEST') {
      printCli(`Validating components in: ${result.filePath}\n`)
      contentResults = await validatePluginContents(result.filePath)
    }

    const results = [result, ...contentResults]
    const outcome = pluginValidationOutcome(results, { strict })
    const runs =
      result.errors[0]?.code !== 'NO_MANIFEST'
        ? await collectPluginRunsSummary(result.filePath, result.fileType)
        : undefined

    if (options.json) {
      process.stdout.write(
        jsonStringify(
          serializeValidationReport(results, {
            success: outcome.allSuccess,
            strict,
            runs,
          }),
        ) + '\n',
      )
      await drainAndExit(outcome.allSuccess ? 0 : 1)
      return
    }

    if (result.errors[0]?.code !== 'NO_MANIFEST') {
      printCli(`Validating ${result.fileType} manifest: ${result.filePath}\n`)
      printValidationResult(result)
    }
    for (const r of contentResults) {
      printCli(`Validating ${r.fileType}: ${r.filePath}\n`)
      printValidationResult(r)
    }

    // Official 2.1.333 (#157): print Runs list for commands/servers named in
    // plugin or marketplace files.
    if (runs !== undefined) {
      const runLines = formatPluginRunsLines(runs)
      if (runLines.length > 0) {
        printCli('Runs:\n')
        for (const line of runLines) {
          printCli(formatCliDetail(line))
        }
        printCli('')
      }
    }

    // #352: README install advice is printed for human output and never
    // changes the verdict or exit code, even under --strict.
    const advice = await collectReadmeInstallAdvice(
      manifestPath,
      result,
      contentResults,
    )
    for (const line of formatReadmeInstallAdvice(advice)) {
      printCli(`${line}\n`)
    }

    if (outcome.allSuccess) {
      await cliOkDrained(
        outcome.hasWarnings
          ? formatCliSuccess('Validation passed with warnings')
          : formatCliSuccess('Validation passed'),
      )
    } else {
      printCli(
        strict
          ? formatCliError(
              'Validation failed (--strict treats warnings as errors)',
            )
          : formatCliError('Validation failed'),
      )
      await drainAndExit(1)
    }
  } catch (error) {
    logError(error)
    console.error(
      Io(
        formatCliError(
          `Unexpected error during validation: ${errorMessage(error)}`,
        ),
      ),
    )
    await drainAndExit(2)
  }
}

async function measureDirectoryBytes(dirPath: string): Promise<number> {
  const { readdir, stat } = await import('node:fs/promises')
  let total = 0
  const entries = await readdir(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      total += await measureDirectoryBytes(full)
    } else if (entry.isFile()) {
      const info = await stat(full)
      total += info.size
    }
  }
  return total
}

export type BuiltinPluginListEntry = {
  id: string
  version: string
  scope: 'user' | 'managed'
  enabled: boolean
  errors?: string[]
  notes?: string[]
  hasUserConfig?: boolean
  displayName?: string
  summary?: string
  category?: BuiltinPluginCategory
  defaultEnabled?: boolean
  lock?: BuiltinPluginOrgLock
}

/**
 * Official 2.1.334 (`chunk-mdqqrn12.js` `EYd`): build built-in plugin entries
 * for `claude plugin list`. Locked-off built-ins (disabled via policySettings)
 * are excluded unless `--json` and `--locked-off` are both passed (and not in
 * remote mode).
 */
export function buildBuiltinPluginListEntries(params: {
  allLoadedPlugins: readonly LoadedPlugin[]
  loadErrors: readonly import('../../types/plugin.js').PluginError[]
  loadWarnings: readonly import('../../types/plugin.js').PluginWarning[]
  options: {
    json?: boolean
    cowork?: boolean
    lockedOff?: boolean
  }
  isBuiltinInitialized?: boolean
  isRemote?: boolean
}): BuiltinPluginListEntry[] {
  const includeBuiltins =
    !params.options.cowork &&
    (params.isBuiltinInitialized ?? isBuiltinPluginsInitialized())
  if (!includeBuiltins) return []
  const includeListingMeta =
    Boolean(params.options.json) &&
    !(params.isRemote ?? isEnvTruthy(process.env.CLAUDE_CODE_REMOTE))

  return params.allLoadedPlugins
    .filter(
      p =>
        p.isBuiltin === true &&
        ((includeListingMeta && Boolean(params.options.lockedOff)) ||
          getBuiltinPluginOrgLock(p.source) !== 'off'),
    )
    .sort((a, b) => a.source.localeCompare(b.source))
    .map(p => {
      const pErrors = params.loadErrors
        .filter(
          e => e.source === p.source || ('plugin' in e && e.plugin === p.name),
        )
        .map(getPluginErrorMessage)
      const pNotes = params.loadWarnings
        .filter(w => w.source === p.source || (w.plugin && w.plugin === p.name))
        .map(getPluginWarningMessage)
      const orgLock = getBuiltinPluginOrgLock(p.source)
      const listing = includeListingMeta ? builtinListingOf(p) : undefined
      const hasUserConfig =
        p.manifest.userConfig !== undefined &&
        Object.keys(p.manifest.userConfig).length > 0
      return {
        id: p.source,
        version: p.manifest.version ?? 'unknown',
        scope: orgLock !== undefined ? 'managed' : 'user',
        enabled: p.enabled !== false,
        ...(pErrors.length > 0 ? { errors: pErrors } : {}),
        ...(pNotes.length > 0 ? { notes: pNotes } : {}),
        ...(hasUserConfig ? { hasUserConfig: true } : {}),
        ...(includeListingMeta
          ? {
              displayName: getBuiltinPluginDisplayName(p.name),
              summary: listing?.summary,
              category: listing?.group,
              defaultEnabled: listing?.isOnByDefault,
              ...(listing?.lock !== undefined ? { lock: listing.lock } : {}),
            }
          : {}),
      }
    })
}

/**
 * #199 (2.1.336, gold chunk-3w20byn1.js): Format human-readable `claude plugin list`
 * status so plugins that loaded with partial component errors display `partly loaded`
 * instead of unconditionally printing `failed to load`.
 */
export function formatCliPluginListStatus(opts: {
  loadStatus: 'loaded' | 'partly-loaded' | 'load-failed'
  isEnabled: boolean
}): string {
  if (opts.loadStatus === 'partly-loaded') {
    return formatCliWarning('partly loaded')
  }
  if (opts.loadStatus === 'load-failed') {
    return formatCliError('failed to load')
  }
  return opts.isEnabled
    ? formatCliSuccess('enabled')
    : formatCliInactive('disabled')
}

// plugin list (lines 5217–5416)
export async function pluginListHandler(options: {
  json?: boolean
  available?: boolean
  cowork?: boolean
  dataSize?: boolean | string
  lockedOff?: boolean
}): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  logEvent('tengu_plugin_list_command', {})

  const installedData = loadInstalledPluginsV2()
  if (
    options.json &&
    typeof options.dataSize === 'string' &&
    !(
      Object.hasOwn(installedData.plugins, options.dataSize) &&
      (installedData.plugins[options.dataSize]?.length ?? 0) > 0
    )
  ) {
    return cliError('--data-size names a plugin that is not installed')
  }
  const { getPluginEditableScopes } = await import(
    '../../utils/plugins/pluginStartupCheck.js'
  )
  const enabledPlugins = getPluginEditableScopes()

  const pluginIds = Object.keys(installedData.plugins)

  // Load all plugins once. The JSON and human paths both need:
  //  - loadErrors (to show load failures per plugin)
  //  - inline plugins (session-only via --plugin-dir, source='name@inline')
  //    which are NOT in installedData.plugins (V2 bookkeeping) — they must
  //    be surfaced separately or `plugin list` silently ignores --plugin-dir.
  const {
    enabled: loadedEnabled,
    disabled: loadedDisabled,
    errors: loadErrors,
    warnings: loadWarnings = [],
  } = await loadAllPlugins()
  const allLoadedPlugins = [...loadedEnabled, ...loadedDisabled]
  const loadedEnabledIds = new Set(loadedEnabled.map(p => p.source))
  const inlinePlugins = allLoadedPlugins.filter(p =>
    p.source.endsWith('@inline'),
  )
  const syncedPlugins = allLoadedPlugins.filter(p =>
    p.source.endsWith(`@${SYNCED_MARKETPLACE_NAME}`),
  )
  const syncedLoadErrors = loadErrors.filter(
    e =>
      e.source.endsWith(`@${SYNCED_MARKETPLACE_NAME}`) ||
      e.source.startsWith(`${SYNCED_MARKETPLACE_NAME}[`),
  )
  // Path-level inline failures (dir doesn't exist, parse error before
  // manifest is read) use source='inline[N]'. Plugin-level errors after
  // manifest read use source='name@inline'. Collect both for the session
  // section — these are otherwise invisible since they have no pluginId.
  const inlineLoadErrors = loadErrors.filter(
    e => e.source.endsWith('@inline') || e.source.startsWith('inline['),
  )
  const builtinEntries = buildBuiltinPluginListEntries({
    allLoadedPlugins,
    loadErrors,
    loadWarnings,
    options,
  })

  if (options.json) {
    // Create a map of plugin source to loaded plugin for quick lookup
    const loadedPluginMap = new Map(allLoadedPlugins.map(p => [p.source, p]))

    const plugins: Array<
      | {
          id: string
          version: string
          scope: string
          enabled: boolean
          installPath: string
          installedAt?: string
          lastUpdated?: string
          projectPath?: string
          mcpServers?: Record<string, unknown>
          errors?: string[]
          warnings?: string[]
          dataSizeBytes?: number
          /** #10 (2.1.335): true when required by managed organization policy. */
          requiredByOrganization?: boolean
          /** #199 (2.1.336): distinguishes partial component load failure from full load failure. */
          loadStatus?: 'loaded' | 'partly-loaded' | 'load-failed'
        }
      | BuiltinPluginListEntry
    > = []

    const { getClaudeConfigHomeDir } = await import('../../utils/envUtils.js')
    for (const pluginId of pluginIds.sort()) {
      const installations = installedData.plugins[pluginId]
      if (!installations || installations.length === 0) continue

      let dataSizeBytes: number | undefined
      if (options.dataSize === true || options.dataSize === pluginId) {
        const dataDir = join(
          getClaudeConfigHomeDir(),
          'plugins',
          'data',
          pluginId,
        )
        try {
          dataSizeBytes = await measureDirectoryBytes(dataDir)
        } catch {
          dataSizeBytes = undefined
        }
      }

      // Find loading errors for this plugin
      const pluginName = parsePluginIdentifier(pluginId).name
      const pluginErrors = loadErrors
        .filter(
          e =>
            e.source === pluginId || ('plugin' in e && e.plugin === pluginName),
        )
        .map(getPluginErrorMessage)
      const pluginWarnings = loadWarnings
        .filter(
          w => w.source === pluginId || (w.plugin && w.plugin === pluginName),
        )
        .map(getPluginWarningMessage)

      for (const installation of installations) {
        // Try to find the loaded plugin to get MCP servers
        const loadedPlugin = loadedPluginMap.get(pluginId)
        let mcpServers: Record<string, unknown> | undefined

        if (loadedPlugin) {
          // Official 2.1.352 (#350): preserve ${user_config.*} placeholders for
          // .mcpb/.dxt servers in `claude plugin list --json` just like regular
          // plugin MCP configs.
          const servers = await loadPluginMcpServers(loadedPlugin, [], {
            preserveUserConfigPlaceholders: true,
          })
          if (servers && Object.keys(servers).length > 0) {
            mcpServers = servers
          } else if (
            loadedPlugin.mcpServers &&
            Object.keys(loadedPlugin.mcpServers).length > 0
          ) {
            mcpServers = loadedPlugin.mcpServers
          }
        }

        const requiredByOrg = isPluginRequiredByOrganization(
          pluginId,
          loadedPlugin?.installationPreference,
        )
        const loadStatus = classifyPluginLoadStatus(
          pluginId,
          loadedEnabledIds,
          loadErrors,
        )
        plugins.push({
          id: pluginId,
          version: installation.version || 'unknown',
          scope: installation.scope,
          enabled: resolvePluginEnabled(pluginId, enabledPlugins.has(pluginId)),
          installPath: installation.installPath,
          installedAt: installation.installedAt,
          lastUpdated: installation.lastUpdated,
          projectPath: installation.projectPath,
          mcpServers,
          ...(requiredByOrg ? { requiredByOrganization: true } : {}),
          ...(loadStatus !== 'loaded' ? { loadStatus } : {}),
          errors: pluginErrors.length > 0 ? pluginErrors : undefined,
          warnings: pluginWarnings.length > 0 ? pluginWarnings : undefined,
          ...(dataSizeBytes !== undefined ? { dataSizeBytes } : {}),
        })
      }
    }

    // Session-only plugins: scope='session', no install metadata.
    // Filter from inlineLoadErrors (not loadErrors) so an installed plugin
    // with the same manifest name doesn't cross-contaminate via e.plugin.
    // The e.plugin fallback catches the dirName≠manifestName case:
    // createPluginFromPath tags errors with `${dirName}@inline` but
    // plugin.source is reassigned to `${manifest.name}@inline` afterward
    // (pluginLoader.ts loadInlinePlugins), so e.source !== p.source when
    // a dev checkout dir like ~/code/my-fork/ has manifest name 'cool-plugin'.
    for (const p of inlinePlugins) {
      const servers =
        (await loadPluginMcpServers(p, [], {
          preserveUserConfigPlaceholders: true,
        })) || p.mcpServers
      const pErrors = inlineLoadErrors
        .filter(
          e => e.source === p.source || ('plugin' in e && e.plugin === p.name),
        )
        .map(getPluginErrorMessage)
      const requiredByOrg = isPluginRequiredByOrganization(
        p.source,
        p.installationPreference,
      )
      const loadStatus = classifyPluginLoadStatus(
        p.source,
        loadedEnabledIds,
        inlineLoadErrors,
      )
      plugins.push({
        id: p.source,
        version: p.manifest.version ?? 'unknown',
        scope: 'session',
        enabled: p.enabled !== false,
        installPath: p.path,
        mcpServers:
          servers && Object.keys(servers).length > 0 ? servers : undefined,
        ...(requiredByOrg ? { requiredByOrganization: true } : {}),
        ...(loadStatus !== 'loaded' ? { loadStatus } : {}),
        errors: pErrors.length > 0 ? pErrors : undefined,
      })
    }
    // Path-level inline failures (--plugin-dir /nonexistent): no LoadedPlugin
    // exists so the loop above can't surface them. Mirror the human-path
    // handling so JSON consumers see the failure instead of silent omission.
    for (const e of inlineLoadErrors.filter(e =>
      e.source.startsWith('inline['),
    )) {
      plugins.push({
        id: e.source,
        version: 'unknown',
        scope: 'session',
        enabled: false,
        installPath: 'path' in e && typeof e.path === 'string' ? e.path : '',
        errors: [getPluginErrorMessage(e)],
      })
    }

    // densable iN — claude.ai-synced plugins show as name@synced
    for (const p of syncedPlugins) {
      const servers =
        (await loadPluginMcpServers(p, [], {
          preserveUserConfigPlaceholders: true,
        })) || p.mcpServers
      const pErrors = syncedLoadErrors
        .filter(
          e => e.source === p.source || ('plugin' in e && e.plugin === p.name),
        )
        .map(getPluginErrorMessage)
      const requiredByOrg = isPluginRequiredByOrganization(
        p.source,
        p.installationPreference,
      )
      const loadStatus = classifyPluginLoadStatus(
        p.source,
        loadedEnabledIds,
        syncedLoadErrors,
      )
      plugins.push({
        id: p.source,
        version: p.manifest.version ?? 'unknown',
        scope: SYNCED_MARKETPLACE_NAME,
        enabled: p.enabled !== false,
        installPath: p.path,
        mcpServers:
          servers && Object.keys(servers).length > 0 ? servers : undefined,
        ...(requiredByOrg ? { requiredByOrganization: true } : {}),
        ...(loadStatus !== 'loaded' ? { loadStatus } : {}),
        errors: pErrors.length > 0 ? pErrors : undefined,
      })
    }
    for (const e of syncedLoadErrors.filter(e =>
      e.source.startsWith(`${SYNCED_MARKETPLACE_NAME}[`),
    )) {
      plugins.push({
        id: e.source,
        version: 'unknown',
        scope: SYNCED_MARKETPLACE_NAME,
        enabled: false,
        installPath: 'path' in e && typeof e.path === 'string' ? e.path : '',
        errors: [getPluginErrorMessage(e)],
      })
    }

    plugins.push(...builtinEntries)

    // If --available is set, also load available plugins from marketplaces
    if (options.available) {
      const available: Array<{
        pluginId: string
        name: string
        description?: string
        marketplaceName: string
        version?: string
        source: PluginSource
        installCount?: number
      }> = []

      try {
        const [config, installCounts] = await Promise.all([
          loadKnownMarketplacesConfig(),
          getInstallCounts(),
        ])
        const { marketplaces } =
          await loadMarketplacesWithGracefulDegradation(config)

        for (const {
          name: marketplaceName,
          data: marketplace,
        } of marketplaces) {
          if (marketplace) {
            for (const entry of marketplace.plugins) {
              const pluginId = createPluginId(entry.name, marketplaceName)
              // Only include plugins that are not already installed
              if (!isPluginInstalled(pluginId)) {
                available.push({
                  pluginId,
                  name: entry.name,
                  description: entry.description,
                  marketplaceName,
                  version: entry.version,
                  source: entry.source,
                  installCount: installCounts?.get(pluginId),
                })
              }
            }
          }
        }
      } catch {
        // Silently ignore marketplace loading errors
      }

      cliOk(jsonStringify({ installed: plugins, available }, null, 2))
    } else {
      cliOk(jsonStringify(plugins, null, 2))
    }
  }

  if (
    pluginIds.length === 0 &&
    inlinePlugins.length === 0 &&
    syncedPlugins.length === 0 &&
    builtinEntries.length === 0
  ) {
    // inlineLoadErrors can exist with zero inline plugins (e.g. --plugin-dir
    // points at a nonexistent path). Don't early-exit over them — fall
    // through to the session section so the failure is visible.
    if (inlineLoadErrors.length === 0 && syncedLoadErrors.length === 0) {
      cliOk(
        'No plugins installed. Use `claude plugin install` to install a plugin.',
      )
    }
  }

  const knownMarketplaces = await loadKnownMarketplacesConfigSafe()

  if (pluginIds.length > 0) {
    printCli('Installed plugins:\n')
  }

  for (const pluginId of pluginIds.sort()) {
    const installations = installedData.plugins[pluginId]
    if (!installations || installations.length === 0) continue

    // Find loading errors for this plugin
    const pluginName = parsePluginIdentifier(pluginId).name
    const pluginErrors = loadErrors.filter(
      e => e.source === pluginId || ('plugin' in e && e.plugin === pluginName),
    )

    for (const installation of installations) {
      const isEnabled = resolvePluginEnabled(
        pluginId,
        enabledPlugins.has(pluginId),
      )
      const loadStatus = classifyPluginLoadStatus(
        pluginId,
        loadedEnabledIds,
        pluginErrors,
      )
      const status = formatCliPluginListStatus({ loadStatus, isEnabled })
      const scope = installation.scope

      printCli(`  ${figures.pointer} ${pluginId}`)
      const marketplaceName = parsePluginIdentifier(pluginId).marketplace
      const marketplace =
        marketplaceName !== undefined
          ? knownMarketplaces[marketplaceName]
          : undefined
      const loaded = allLoadedPlugins.find(p => p.source === pluginId)
      const source = marketplace?.source
      const folderRoot =
        source?.source === 'directory'
          ? resolve(source.path)
          : source?.source === 'file'
            ? resolve(dirname(source.path))
            : undefined
      const underFolder = (candidate: string | undefined): boolean => {
        if (candidate === undefined || folderRoot === undefined) return false
        const path = resolve(candidate)
        return path === folderRoot || path.startsWith(`${folderRoot}${sep}`)
      }
      // densable Xe: loaded live-folder plugins print their path; an unloaded
      // file/directory install still prints the folder. A cache copy does not.
      const readFrom = loaded
        ? underFolder(loaded.path)
          ? loaded.path
          : undefined
        : underFolder(installation.installPath)
          ? installation.installPath
          : undefined
      const version =
        (readFrom === undefined
          ? installation.version
          : (loaded?.manifest.version ?? installation.version)) || 'unknown'
      printCli(`    Version: ${version}`)
      if (readFrom !== undefined) {
        printCli(`    Read from: ${readFrom}`)
      }
      printCli(`    Scope: ${scope}`)
      printCli(`    Status: ${status}`)
      for (const error of pluginErrors) {
        printCli(`    Error: ${getPluginErrorMessage(error)}`)
      }
      // Official 2.1.323 (#2049, #2211, #1965) & 2.1.326 (#5): display plugin warnings
      // (version-list-not-enabled, deprecated agent setting, engine range, manifest-field-ignored).
      const pluginWarnings = loadWarnings.filter(
        w => w.source === pluginId || (w.plugin && w.plugin === pluginName),
      )
      for (const warning of pluginWarnings) {
        const hint =
          warning.type === 'manifest-field-ignored'
            ? MANIFEST_FIELD_IGNORED_HINT
            : getPluginWarningHint(warning)
        printCli(
          `    Warning: ${getPluginWarningMessage(warning)}${hint ? ` ${hint}` : ''}`,
        )
      }
      printCli('')
    }
  }

  if (inlinePlugins.length > 0 || inlineLoadErrors.length > 0) {
    printCli('Session-only plugins (--plugin-dir):\n')
    for (const p of inlinePlugins) {
      // Same dirName≠manifestName fallback as the JSON path above — error
      // sources use the dir basename but p.source uses the manifest name.
      const pErrors = inlineLoadErrors.filter(
        e => e.source === p.source || ('plugin' in e && e.plugin === p.name),
      )
      const status =
        pErrors.length > 0
          ? formatCliError('loaded with errors')
          : formatCliSuccess('loaded')
      printCli(`  ${figures.pointer} ${p.source}`)
      printCli(`    Version: ${p.manifest.version ?? 'unknown'}`)
      printCli(`    Path: ${p.path}`)
      printCli(`    Status: ${status}`)
      for (const e of pErrors) {
        printCli(`    Error: ${getPluginErrorMessage(e)}`)
      }
      const pWarnings = loadWarnings.filter(
        w => w.source === p.source || (w.plugin && w.plugin === p.name),
      )
      for (const w of pWarnings) {
        const hint =
          w.type === 'manifest-field-ignored'
            ? MANIFEST_FIELD_IGNORED_HINT
            : getPluginWarningHint(w)
        printCli(
          `    Warning: ${getPluginWarningMessage(w)}${hint ? ` ${hint}` : ''}`,
        )
      }
      printCli('')
    }
    // Path-level failures: no LoadedPlugin object exists. Show them so
    // `--plugin-dir /typo` doesn't just silently produce nothing.
    for (const e of inlineLoadErrors.filter(e =>
      e.source.startsWith('inline['),
    )) {
      printCli(
        `  ${figures.pointer} ${e.source}: ${figures.cross} ${getPluginErrorMessage(e)}\n`,
      )
    }
  }

  if (syncedPlugins.length > 0 || syncedLoadErrors.length > 0) {
    printCli('Synced plugins:\n')
    for (const p of syncedPlugins) {
      const pErrors = syncedLoadErrors.filter(
        e => e.source === p.source || ('plugin' in e && e.plugin === p.name),
      )
      const status =
        pErrors.length > 0
          ? formatCliError('loaded with errors')
          : p.enabled !== false
            ? formatCliSuccess('enabled')
            : formatCliInactive('disabled')
      printCli(`  ${figures.pointer} ${p.source}`)
      printCli(`    Version: ${p.manifest.version ?? 'unknown'}`)
      printCli(`    Path: ${p.path}`)
      printCli(`    Status: ${status}`)
      for (const e of pErrors) {
        printCli(`    Error: ${getPluginErrorMessage(e)}`)
      }
      const pWarnings = loadWarnings.filter(
        w => w.source === p.source || (w.plugin && w.plugin === p.name),
      )
      for (const w of pWarnings) {
        const hint =
          w.type === 'manifest-field-ignored'
            ? MANIFEST_FIELD_IGNORED_HINT
            : getPluginWarningHint(w)
        printCli(
          `    Warning: ${getPluginWarningMessage(w)}${hint ? ` ${hint}` : ''}`,
        )
      }
      printCli('')
    }
    for (const e of syncedLoadErrors.filter(e =>
      e.source.startsWith(`${SYNCED_MARKETPLACE_NAME}[`),
    )) {
      printCli(
        `  ${figures.pointer} ${e.source}: ${figures.cross} ${getPluginErrorMessage(e)}\n`,
      )
    }
  }

  if (builtinEntries.length > 0) {
    printCli('Built-in plugins:\n')
    for (const entry of builtinEntries) {
      const loadStatus = entry.errors
        ? entry.enabled
          ? 'partly-loaded'
          : 'load-failed'
        : 'loaded'
      const status = formatCliPluginListStatus({
        loadStatus,
        isEnabled: entry.enabled,
      })
      printCli(`  ${figures.pointer} ${entry.id}`)
      printCli(
        `    Status: ${status}${entry.scope === 'managed' ? ' · required by your org' : ''}`,
      )
      for (const err of entry.errors ?? []) {
        printCli(`    Error: ${err}`)
      }
      for (const note of entry.notes ?? []) {
        printCli(`    Note: ${note}`)
      }
      printCli('')
    }
  }

  // #1960: Show notes when a managed extraKnownMarketplaces takeover has set aside
  // saved data folders, options, or secrets.
  const setAsideData = await listSetAsidePluginData()
  if (setAsideData.holders.length > 0 || setAsideData.leftBehind.length > 0) {
    if (setAsideData.holders.length > 0) {
      printCli(
        `Note: your organization replaced a plugin marketplace with one of the same name, so data saved by the old source's plugins was set aside in ${setAsideData.holders.join(', ')}. To keep it, move it somewhere else.`,
      )
    }
    if (setAsideData.leftBehind.length > 0) {
      printCli(
        `Note: your organization replaced a plugin marketplace with one of the same name, and some data saved by the old source's plugins couldn't be moved. It's still in ${setAsideData.leftBehind.join(', ')}, where a plugin installed under that id can read it.`,
      )
    }
    printCli('')
  }
  const setAsideOptionIds = await listSetAsidePluginIds()
  if (setAsideOptionIds.length > 0) {
    printCli(
      `Note: your organization replaced a plugin marketplace with one of the same name, so options and secrets were set aside for: ${setAsideOptionIds.join(', ')}. Run \`claude plugin restore-set-aside <plugin>\` to restore them, or pass \`--discard\` to delete them.\n`,
    )
  }

  cliOk()
}

// marketplace add (lines 5433–5487)
export type ClaudeAiHostedMarketplace = {
  name: string
  displayName?: string
  source: string
  marketplaceId?: string
  scope?: string
  organizationUuid?: string
  isClaudeAiHosted?: boolean
  tierUnavailable?: boolean
}

export type ClaudeAiHostedMarketplaceTarget = {
  name: string
  localName: string
  marketplaceId?: string
  displayName?: string
  scope?: string
  organizationUuid?: string
}

export type ClaudeAiMarketplaceCacheState = {
  hosted: readonly ClaudeAiHostedMarketplace[]
} | null

/** Official 2.1.337 (`chunk-5xf9g5cx.js` `aEo`) hosted marketplace catalog filename under `plugins/synced/`. */
export const CLAUDEAI_MARKETPLACES_CACHE_FILE = '.marketplaces.json'

/** Official 2.1.337 (`chunk-872997pb.js` `mQr`) claude.ai hosted marketplace registry filename. */
export const CLAUDEAI_KNOWN_MARKETPLACES_FILE =
  'known_marketplaces_claudeai.json'

const CLAUDEAI_MARKETPLACE_LOCAL_PREFIX = 'claudeai-'

/** Official 2.1.337 (`chunk-872997pb.js` `uba`): normalize a hosted marketplace name to `claudeai-<slug>`. */
export function formatClaudeAiHostedLocalName(name: string): string {
  const trimmed = name.trim()
  if (trimmed.toLowerCase().startsWith(CLAUDEAI_MARKETPLACE_LOCAL_PREFIX)) {
    const rest = trimmed
      .slice(CLAUDEAI_MARKETPLACE_LOCAL_PREFIX.length)
      .normalize('NFKD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '')
    if (rest.length > 0) {
      return `${CLAUDEAI_MARKETPLACE_LOCAL_PREFIX}${rest}`.slice(0, 128)
    }
  }
  const slug = trimmed
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .slice(0, 128 - CLAUDEAI_MARKETPLACE_LOCAL_PREFIX.length)
    .replace(/^-+|-+$/g, '')
  return slug ? `${CLAUDEAI_MARKETPLACE_LOCAL_PREFIX}${slug}` : trimmed
}

function extractHostedMarketplaceEntry(
  raw: unknown,
  bucketOrgUuid?: string,
): ClaudeAiHostedMarketplace | null {
  if (typeof raw !== 'object' || raw === null) return null
  const row = raw as Record<string, unknown>
  const name = typeof row.name === 'string' ? row.name.trim() : ''
  if (!name) return null
  const displayNameRaw =
    typeof row.display_name === 'string'
      ? row.display_name.trim()
      : typeof row.displayName === 'string'
        ? row.displayName.trim()
        : undefined
  const marketplaceId =
    typeof row.id === 'string' && row.id.trim().length > 0
      ? row.id.trim()
      : typeof row.marketplaceId === 'string' &&
          row.marketplaceId.trim().length > 0
        ? row.marketplaceId.trim()
        : undefined
  const scope =
    typeof row.scope === 'string' && row.scope.trim().length > 0
      ? row.scope.trim()
      : undefined
  const organizationUuid =
    typeof row.organizationUuid === 'string' &&
    row.organizationUuid.trim().length > 0
      ? row.organizationUuid.trim()
      : typeof row.organization_uuid === 'string' &&
          row.organization_uuid.trim().length > 0
        ? row.organization_uuid.trim()
        : bucketOrgUuid
  const srcObj =
    typeof row.source === 'object' && row.source !== null
      ? (row.source as Record<string, unknown>)
      : null
  const explicitExternalSource =
    typeof row.source === 'string' && row.source.trim().length > 0
      ? row.source.trim()
      : srcObj && typeof srcObj.url === 'string' && srcObj.url.trim().length > 0
        ? srcObj.url.trim()
        : srcObj &&
            typeof srcObj.repo === 'string' &&
            srcObj.repo.trim().length > 0
          ? srcObj.repo.trim()
          : null
  const isClaudeAiHosted =
    srcObj?.source === 'claudeai' || explicitExternalSource === null
  return {
    name,
    ...(displayNameRaw ? { displayName: displayNameRaw } : {}),
    source: explicitExternalSource ?? '',
    ...(marketplaceId ? { marketplaceId } : {}),
    ...(scope ? { scope } : {}),
    ...(organizationUuid ? { organizationUuid } : {}),
    ...(isClaudeAiHosted ? { isClaudeAiHosted: true } : {}),
    ...(row.tierUnavailable === true ? { tierUnavailable: true } : {}),
  }
}

/**
 * Official 2.1.337 (#52, `chunk-872997pb.js@1770684` `don` / `fba`):
 * Read the synced claude.ai hosted marketplace catalog (`.marketplaces.json` in
 * `plugins/synced/` or its account bucket subdirectories), NOT `known_marketplaces.json`.
 * Returns `null` when the catalog cache is cold/absent so cold-sync runs on demand.
 */
export async function readClaudeAiHostedMarketplaceCache(
  syncedRoot: string = getSyncedPluginsRoot(),
): Promise<ClaudeAiMarketplaceCacheState> {
  const candidateFiles: Array<{ filePath: string; bucketOrgUuid?: string }> = [
    { filePath: join(syncedRoot, CLAUDEAI_MARKETPLACES_CACHE_FILE) },
  ]
  const entries = await readdir(syncedRoot, { withFileTypes: true }).catch(
    () => [],
  )
  for (const entry of entries) {
    if (entry.isDirectory()) {
      candidateFiles.push({
        filePath: join(
          syncedRoot,
          entry.name,
          CLAUDEAI_MARKETPLACES_CACHE_FILE,
        ),
        bucketOrgUuid: entry.name,
      })
    }
  }

  let foundCatalogFile = false
  const hosted: ClaudeAiHostedMarketplace[] = []
  const seenKeys = new Set<string>()

  for (const { filePath, bucketOrgUuid } of candidateFiles) {
    const rawText = await readFile(filePath, 'utf-8').catch(() => null)
    if (rawText === null) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      continue
    }
    if (typeof parsed !== 'object' || parsed === null) continue
    foundCatalogFile = true
    const rec = parsed as Record<string, unknown>
    const rawList = Array.isArray(rec.rows)
      ? rec.rows
      : Array.isArray(rec.hosted)
        ? rec.hosted
        : []
    for (const item of rawList) {
      const normalized = extractHostedMarketplaceEntry(item, bucketOrgUuid)
      if (!normalized) continue
      const key =
        normalized.isClaudeAiHosted && normalized.marketplaceId
          ? `id:${normalized.marketplaceId}`
          : `name:${normalized.name.toLowerCase()}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      hosted.push(normalized)
    }
  }

  return foundCatalogFile ? { hosted } : null
}

/**
 * #52 (gold `async function wn` in chunk-3w20byn1.js): resolve a `--claudeai`
 * marketplace name against the local claude.ai hosted catalog cache (`don`);
 * when the cache is cold (`null`) or does not list the requested name right
 * after first sign-in, trigger an on-demand sync and re-read BEFORE failing
 * with `tier_unavailable` or `not_listed`.
 */
export async function resolveClaudeAiMarketplaceWithColdSync(
  requestedName: string,
  deps?: {
    syncedRoot?: string
    readCache?: () => Promise<ClaudeAiMarketplaceCacheState>
    triggerSync?: () => Promise<void>
  },
): Promise<
  | {
      kind: 'ok'
      source: string
      syncedOnDemand: boolean
      hosted?: ClaudeAiHostedMarketplaceTarget
    }
  | {
      kind: 'error'
      code: 'tier_unavailable' | 'not_listed' | 'ambiguous_name'
      message: string
    }
> {
  const readCache =
    deps?.readCache ??
    (() => readClaudeAiHostedMarketplaceCache(deps?.syncedRoot))
  const triggerSync =
    deps?.triggerSync ??
    (async () => {
      const mod = await import(
        '../../utils/plugins/syncedPluginCloudSync.js'
      ).catch(() => null)
      if (mod) {
        await mod
          .syncClaudeAiMarketplacesCatalog({
            ...(deps?.syncedRoot ? { syncedRoot: deps.syncedRoot } : {}),
            forceRefresh: true,
          })
          .catch(() => {})
        await mod.syncCloudSyncedPlugins().catch(() => {})
      }
    })

  const lookup = (cache: ClaudeAiMarketplaceCacheState) => {
    if (cache === null) return { kind: 'none' as const }
    const needle = requestedName.trim().toLowerCase()
    const exactHit = cache.hosted.find(
      item =>
        item.name.toLowerCase() === needle ||
        (item.isClaudeAiHosted === true &&
          formatClaudeAiHostedLocalName(item.name).toLowerCase() === needle),
    )
    if (exactHit) {
      if (exactHit.tierUnavailable) {
        return { kind: 'tier_unavailable' as const, hit: exactHit }
      }
      return { kind: 'ok' as const, hit: exactHit }
    }
    const displayHits = cache.hosted.filter(
      item => item.displayName?.toLowerCase() === needle,
    )
    if (displayHits.length > 1) {
      return {
        kind: 'ambiguous' as const,
        localNames: displayHits.map(item =>
          item.isClaudeAiHosted
            ? formatClaudeAiHostedLocalName(item.name)
            : item.name,
        ),
      }
    }
    const hit = displayHits[0]
    if (!hit) return { kind: 'none' as const }
    if (hit.tierUnavailable) return { kind: 'tier_unavailable' as const, hit }
    return { kind: 'ok' as const, hit }
  }

  let cache = await readCache().catch(() => null)
  let match = lookup(cache)
  let syncedOnDemand = false
  if (cache === null || match.kind === 'none') {
    await triggerSync().catch(() => {})
    syncedOnDemand = true
    cache = await readCache().catch(() => null)
    match = lookup(cache)
  }
  if (match.kind === 'ok') {
    if (match.hit.isClaudeAiHosted || match.hit.source.trim().length === 0) {
      return {
        kind: 'ok',
        source: match.hit.source,
        syncedOnDemand,
        hosted: {
          name: match.hit.name,
          localName: formatClaudeAiHostedLocalName(match.hit.name),
          ...(match.hit.marketplaceId
            ? { marketplaceId: match.hit.marketplaceId }
            : {}),
          ...(match.hit.displayName
            ? { displayName: match.hit.displayName }
            : {}),
          ...(match.hit.scope ? { scope: match.hit.scope } : {}),
          ...(match.hit.organizationUuid
            ? { organizationUuid: match.hit.organizationUuid }
            : {}),
        },
      }
    }
    return { kind: 'ok', source: match.hit.source, syncedOnDemand }
  }
  if (match.kind === 'ambiguous') {
    return {
      kind: 'error',
      code: 'ambiguous_name',
      message: `claude.ai hosts more than one marketplace called "${requestedName}" for this account — add it by its unique name instead: ${match.localNames.join(', ')} (claude plugin marketplace list)`,
    }
  }
  if (match.kind === 'tier_unavailable') {
    return {
      kind: 'error',
      code: 'tier_unavailable',
      message: `Marketplace "${requestedName}" is not available on your current claude.ai plan.`,
    }
  }
  return {
    kind: 'error',
    code: 'not_listed',
    message: `Marketplace "${requestedName}" was not found in your claude.ai account.`,
  }
}

/**
 * Official 2.1.337 (`chunk-872997pb.js` `old` / `ghe` / `ojn`):
 * Persist a claude.ai hosted marketplace entry into
 * `<pluginsDir>/known_marketplaces_claudeai.json` atomically.
 */
export async function addClaudeAiHostedMarketplaceEntry(
  target: ClaudeAiHostedMarketplaceTarget,
  options?: { pluginsDir?: string },
): Promise<{ name: string; alreadyAdded: boolean }> {
  const pluginsDir = options?.pluginsDir ?? getPluginsDirectory()
  const registryPath = join(pluginsDir, CLAUDEAI_KNOWN_MARKETPLACES_FILE)
  await mkdir(pluginsDir, { recursive: true })
  let current: Record<string, Record<string, unknown>> = {}
  const existingText = await readFile(registryPath, 'utf8').catch(() => null)
  if (existingText !== null) {
    try {
      const parsed = JSON.parse(existingText) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        current = parsed as Record<string, Record<string, unknown>>
      }
    } catch {
      current = {}
    }
  }
  const localName =
    target.localName || formatClaudeAiHostedLocalName(target.name)
  for (const [existingName, existingEntry] of Object.entries(current)) {
    const existingSource = existingEntry?.source as
      | Record<string, unknown>
      | undefined
    if (
      (target.marketplaceId &&
        existingSource?.marketplaceId === target.marketplaceId) ||
      existingName.toLowerCase() === localName.toLowerCase()
    ) {
      return { name: existingName, alreadyAdded: true }
    }
  }
  const next: Record<string, Record<string, unknown>> = {
    ...current,
    [localName]: {
      source: {
        source: 'claudeai',
        ...(target.marketplaceId
          ? { marketplaceId: target.marketplaceId }
          : {}),
        ...(target.organizationUuid
          ? { organizationUuid: target.organizationUuid }
          : {}),
        ...(target.scope ? { scope: target.scope } : {}),
      },
      ...(target.displayName && target.displayName !== localName
        ? { displayName: target.displayName }
        : {}),
      ...(target.scope ? { scope: target.scope } : {}),
      lastUpdated: new Date().toISOString(),
    },
  }
  const tmpPath = `${registryPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`
  try {
    await writeFile(tmpPath, JSON.stringify(next, null, 2), 'utf8')
    await rename(tmpPath, registryPath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }
  return { name: localName, alreadyAdded: false }
}

export async function marketplaceAddHandler(
  source: string,
  options: {
    cowork?: boolean
    sparse?: string[]
    scope?: string
    claudeai?: boolean
    fromLink?: boolean
    resolveOnly?: boolean
    json?: boolean
  },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  if (options.resolveOnly && !options.fromLink) {
    return cliError('--resolve-only requires --from-link')
  }
  if (
    options.resolveOnly &&
    ((options.sparse && options.sparse.length > 0) ||
      options.scope !== undefined)
  ) {
    return cliError('--resolve-only cannot be used with --sparse or --scope')
  }
  try {
    if (options.resolveOnly) {
      const known = await loadKnownMarketplacesConfigSafe(getPinnedStorageV5())
      const match = Object.keys(known).find(k => k === source) ?? null
      return cliOk(jsonStringify({ existing: match }))
    }

    if (options.claudeai) {
      if (
        (options.sparse && options.sparse.length > 0) ||
        options.scope !== undefined
      ) {
        return cliError(
          formatCliError(
            '--claudeai takes only the marketplace name (no --sparse or --scope: a claude.ai marketplace is hosted for your account, not declared in settings)',
          ),
        )
      }
      if (options.fromLink) {
        return cliError(
          formatCliError("--claudeai can't be combined with --from-link"),
        )
      }
      // #52 (2.1.335/2.1.337): Cold-cache on-demand sync fallback for `--claudeai`
      // right after first sign-in, plus direct hosted marketplace registration for
      // official `.marketplaces.json` rows (`{ id, name, display_name }` without a git URL/repo).
      const resolvedFromClaudeAi =
        await resolveClaudeAiMarketplaceWithColdSync(source)
      if (resolvedFromClaudeAi.kind === 'error') {
        return cliError(formatCliError(resolvedFromClaudeAi.message))
      }
      if (resolvedFromClaudeAi.hosted) {
        const { name, alreadyAdded } = await addClaudeAiHostedMarketplaceEntry(
          resolvedFromClaudeAi.hosted,
        )
        clearAllCaches()
        logEvent('tengu_marketplace_added', {
          source_type:
            'claudeai' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        if (options.json) {
          return cliOk(
            jsonStringify({
              command: 'marketplace-add',
              outcome: 'ok',
              name,
              source: 'claudeai',
              added: !alreadyAdded,
            }),
          )
        }
        const label = resolvedFromClaudeAi.hosted.displayName
          ? `${resolvedFromClaudeAi.hosted.displayName} (${name})`
          : name
        const line = alreadyAdded
          ? re(
              formatCliSuccess(
                `Marketplace '${label}' is already added (hosted on claude.ai)`,
              ),
            )
          : re(
              formatCliActionSuccess(
                `Successfully added marketplace: ${label} — hosted on claude.ai`,
              ),
            )
        return cliOk(line)
      }
      source = resolvedFromClaudeAi.source
    }

    const parsed = await parseMarketplaceInput(source)

    if (!parsed) {
      cliError(
        formatCliError(
          'Invalid marketplace source format. Try: owner/repo, https://..., or ./path',
        ),
      )
    }

    if ('error' in parsed) {
      cliError(formatCliError(parsed.error))
    }

    // Validate scope
    const scope = options.scope ?? 'user'
    if (scope !== 'user' && scope !== 'project' && scope !== 'local') {
      cliError(
        formatCliError(
          `Invalid scope '${scope}'. Use: user, project, or local`,
        ),
      )
    }
    const settingSource = scopeToSettingSource(scope)

    let marketplaceSource = parsed

    if (options.sparse && options.sparse.length > 0) {
      if (
        marketplaceSource.source === 'github' ||
        marketplaceSource.source === 'git'
      ) {
        marketplaceSource = {
          ...marketplaceSource,
          sparsePaths: options.sparse,
        }
      } else {
        cliError(
          formatCliError(
            `--sparse is only supported for github and git marketplace sources (got: ${marketplaceSource.source})`,
          ),
        )
      }
    }

    printCli('Adding marketplace...')

    const { name, alreadyMaterialized, resolvedSource } =
      await addMarketplaceSource(marketplaceSource, message => {
        printCli(message)
      })

    // Write intent to settings at the requested scope
    saveMarketplaceToSettings(name, { source: resolvedSource }, settingSource)

    clearAllCaches()

    let sourceType = marketplaceSource.source
    if (marketplaceSource.source === 'github') {
      sourceType =
        marketplaceSource.repo as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
    }
    logEvent('tengu_marketplace_added', {
      source_type:
        sourceType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })

    if (options.fromLink) {
      return cliOk(jsonStringify({ name, added: !alreadyMaterialized }))
    }
    if (options.json) {
      return cliOk(
        jsonStringify({
          command: 'marketplace-add',
          outcome: 'ok',
          name,
          scope,
          added: !alreadyMaterialized,
        }),
      )
    }

    const successLine = alreadyMaterialized
      ? re(
          formatCliSuccess(
            `Marketplace '${name}' already on disk — declared in ${scope} settings`,
          ),
        )
      : re(
          formatCliActionSuccess(
            `Successfully added marketplace: ${name} (declared in ${scope} settings)`,
          ),
        )
    cliOk(appendSettingsLoadWarning(successLine, scope))
  } catch (error) {
    handleMarketplaceError(error, 'add marketplace')
  }
}

// marketplace list (lines 5497–5565)
export async function marketplaceListHandler(options: {
  json?: boolean
  cowork?: boolean
}): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  try {
    const config = await loadKnownMarketplacesConfig()
    const names = Object.keys(config)

    if (options.json) {
      const marketplaces = names.sort().map(name => {
        const marketplace = config[name]
        const source = marketplace?.source
        return {
          name,
          source: source?.source,
          ...(source?.source === 'github' && { repo: source.repo }),
          ...(source?.source === 'git' && { url: source.url }),
          ...(source?.source === 'url' && { url: source.url }),
          ...(source?.source === 'directory' && { path: source.path }),
          ...(source?.source === 'file' && { path: source.path }),
          installLocation: marketplace?.installLocation,
        }
      })
      cliOk(jsonStringify(marketplaces, null, 2))
    }

    if (names.length === 0) {
      cliOk('No marketplaces configured')
    }

    printCli('Configured marketplaces:\n')
    names.forEach(name => {
      const marketplace = config[name]
      printCli(`  ${figures.pointer} ${name}`)

      if (marketplace?.source) {
        const src = marketplace.source
        if (src.source === 'github') {
          printCli(`    Source: GitHub (${src.repo})`)
        } else if (src.source === 'git') {
          printCli(`    Source: Git (${src.url})`)
        } else if (src.source === 'url') {
          printCli(`    Source: URL (${src.url})`)
        } else if (src.source === 'directory') {
          printCli(`    Source: Directory (${src.path})`)
        } else if (src.source === 'file') {
          printCli(`    Source: File (${src.path})`)
        }
      }
      printCli('')
    })

    cliOk()
  } catch (error) {
    handleMarketplaceError(error, 'list marketplaces')
  }
}

// marketplace remove (lines 5576–5598)
export async function marketplaceRemoveHandler(
  name: string,
  options: { cowork?: boolean; scope?: string; json?: boolean },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  let scope: ReturnType<typeof settingsSourceFromMarketplaceScope>
  if (options.scope !== undefined) {
    const raw = options.scope
    if (raw !== 'user' && raw !== 'project' && raw !== 'local') {
      cliError(
        formatCliError(`Invalid scope '${raw}'. Use: user, project, or local`),
      )
    }
    scope = settingsSourceFromMarketplaceScope(raw)
  }
  try {
    const removeResult = await removeMarketplaceSource(
      name,
      scope,
      getPinnedStorageV5(),
    )
    clearAllCaches()

    logEvent('tengu_marketplace_removed', {
      marketplace_name:
        name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })

    const cleanupWarnings = removeResult?.warnings ?? []

    if (options.json) {
      return cliOk(
        jsonStringify({
          command: 'marketplace-remove',
          outcome: 'ok',
          name,
          ...(options.scope ? { scope: options.scope } : {}),
          ...(cleanupWarnings.length > 0 ? { warnings: cleanupWarnings } : {}),
        }),
      )
    }

    const warningSuffix =
      cleanupWarnings.length > 0
        ? `\n${cleanupWarnings.map(w => `Warning: ${w}`).join('\n')}`
        : ''
    cliOk(
      `${re(
        formatCliActionSuccess(
          `Successfully removed marketplace: ${name}${options.scope ? ` (from ${options.scope} settings)` : ''}`,
        ),
      )}${warningSuffix}`,
    )
  } catch (error) {
    handleMarketplaceError(error, 'remove marketplace')
  }
}

// marketplace update (lines 5609–5672)
export async function marketplaceUpdateHandler(
  name: string | undefined,
  options: { cowork?: boolean; json?: boolean },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  try {
    if (name) {
      printCli(`Updating marketplace: ${name}...`)

      await refreshMarketplace(
        name,
        message => {
          printCli(message)
        },
        undefined,
        getPinnedStorageV5(),
      )

      clearAllCaches()

      logEvent('tengu_marketplace_updated', {
        marketplace_name:
          name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })

      if (options.json) {
        return cliOk(
          jsonStringify({
            command: 'marketplace-update',
            outcome: 'ok',
            name,
          }),
        )
      }

      cliOk(
        re(formatCliActionSuccess(`Successfully updated marketplace: ${name}`)),
      )
    } else {
      const config = await loadKnownMarketplacesConfig(getPinnedStorageV5())
      const marketplaceNames = Object.keys(config)

      if (marketplaceNames.length === 0) {
        cliOk('No marketplaces configured')
      }

      printCli(`Updating ${marketplaceNames.length} marketplace(s)...`)

      await refreshAllMarketplaces(getPinnedStorageV5())
      clearAllCaches()

      logEvent('tengu_marketplace_updated_all', {
        count:
          marketplaceNames.length as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })

      cliOk(
        formatCliActionSuccess(
          `Successfully updated ${marketplaceNames.length} marketplace(s)`,
        ),
      )
    }
  } catch (error) {
    handleMarketplaceError(error, 'update marketplace(s)')
  }
}

const INSTALL_MARKETPLACE_CLI_USAGE =
  'claude plugin install <plugin> --marketplace <source>'

/**
 * Gold `pluginInstallFromSourceHandler` (#193):
 * `claude plugin install <plugin> --marketplace <source>`
 * Adds the marketplace to userSettings if not already added (under the same
 * policy checks as `claude plugin marketplace add`), then installs the plugin.
 */
export async function pluginInstallFromSourceHandler(
  plugin: string,
  marketplaceSourceInput: string,
  options: {
    scope?: string
    cowork?: boolean
    config?: string[]
    yes?: boolean
    json?: boolean
    acceptCommand?: string
  } = {},
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  const { name: bareName, marketplace: inlineMarketplace } =
    parsePluginIdentifier(plugin)
  if (!bareName || inlineMarketplace) {
    cliError(
      formatCliError(
        `--marketplace needs the plugin's bare name. (a marketplace already added is named after the plugin instead: <plugin>@<marketplace>) Usage: ${INSTALL_MARKETPLACE_CLI_USAGE}`,
      ),
    )
  }

  let marketplaceName: string
  let addedNow = false
  try {
    const parsed = await parseMarketplaceInput(marketplaceSourceInput)
    if (!parsed) {
      cliError(
        formatCliError(
          'Invalid marketplace source format. Try: owner/repo, https://..., or ./path',
        ),
      )
    }
    if ('error' in parsed) {
      cliError(formatCliError(parsed.error))
    }

    const known = await loadKnownMarketplacesConfig()
    const existingEntry = Object.entries(known).find(([, entry]) =>
      isEqual(entry.source, parsed),
    )
    if (existingEntry) {
      marketplaceName = existingEntry[0]
      if (!options.json) {
        printCli(`Marketplace '${marketplaceName}' is already added`)
      }
    } else {
      if (!options.json) {
        printCli('Adding marketplace...')
      }
      const { name, resolvedSource } = await addMarketplaceSource(
        parsed,
        message => {
          if (!options.json) printCli(message)
        },
      )
      saveMarketplaceToSettings(
        name,
        { source: resolvedSource },
        'userSettings',
      )
      clearAllCaches()
      logEvent('tengu_marketplace_added', {
        _PROTO_marketplace_name:
          name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
        source_type:
          parsed.source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      marketplaceName = name
      addedNow = true
      if (!options.json) {
        const line = appendSettingsLoadWarning(
          formatCliActionSuccess(
            `Successfully added marketplace: ${name} (declared in user settings)`,
          ),
          'user',
        )
        printCli(line)
      }
    }

    if (marketplaceName.includes('@') || /\s/.test(marketplaceName)) {
      const suffix = addedNow
        ? ' The marketplace itself was added, and is declared in user settings.'
        : ''
      cliError(
        formatCliError(
          `Marketplace '${marketplaceName}' can't be named after a plugin as <plugin>@<marketplace>, so nothing was installed from it.${suffix}`,
        ),
      )
    }
  } catch (error) {
    handleMarketplaceError(error, 'add marketplace')
  }

  await pluginInstallHandler(`${bareName}@${marketplaceName}`, options)
}

/**
 * Parse raw CLI args after `claude plugin install` when `--marketplace` is used.
 */
export async function pluginInstallFromSourceFromCliArgs(
  args: string[],
): Promise<void> {
  let marketplaceSource: string | undefined
  let scope: string | undefined
  let yes = false
  let json = false
  let cowork = false
  const config: string[] = []
  const positional: string[] = []

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!
    if (token === '--marketplace') {
      marketplaceSource = args[++i]
    } else if (token.startsWith('--marketplace=')) {
      marketplaceSource = token.slice('--marketplace='.length)
    } else if (token === '-s' || token === '--scope') {
      scope = args[++i]
    } else if (token.startsWith('--scope=')) {
      scope = token.slice('--scope='.length)
    } else if (token === '--config') {
      const val = args[++i]
      if (val !== undefined) config.push(val)
    } else if (token.startsWith('--config=')) {
      config.push(token.slice('--config='.length))
    } else if (token === '-y' || token === '--yes') {
      yes = true
    } else if (token === '--json') {
      json = true
    } else if (token === '--cowork') {
      cowork = true
    } else if (!token.startsWith('-')) {
      positional.push(token)
    }
  }

  if (!marketplaceSource) {
    cliError(
      formatCliError(
        `--marketplace needs a marketplace source (owner/repo or a URL). Usage: ${INSTALL_MARKETPLACE_CLI_USAGE}`,
      ),
    )
  }
  if (positional.length !== 1) {
    cliError(
      formatCliError(
        `--marketplace needs exactly one plugin name. Usage: ${INSTALL_MARKETPLACE_CLI_USAGE}`,
      ),
    )
  }

  await pluginInstallFromSourceHandler(positional[0]!, marketplaceSource, {
    scope,
    cowork,
    config: config.length > 0 ? config : undefined,
    yes,
    json,
  })
}

// plugin install (lines 5690–5721) + densable --config KEY=VALUE (BJy/$Jy)
// densable 2.1.229 #4: -y/--yes + ftm/ptm command-source consent before install
export async function pluginInstallHandler(
  plugin: string,
  options: {
    scope?: string
    cowork?: boolean
    config?: string[]
    yes?: boolean
    json?: boolean
    acceptCommand?: string
    replace?: boolean
    marketplace?: string
  },
): Promise<void> {
  if (options.marketplace !== undefined) {
    const { marketplace, ...rest } = options
    await pluginInstallFromSourceHandler(plugin, marketplace, rest)
    return
  }
  if (options.cowork) setUseCoworkPlugins(true)
  const scope = options.scope || 'user'
  if (options.cowork && scope !== 'user') {
    cliError('--cowork can only be used with user scope')
  }
  if (
    !VALID_INSTALLABLE_SCOPES.includes(
      scope as (typeof VALID_INSTALLABLE_SCOPES)[number],
    )
  ) {
    cliError(
      `Invalid scope: ${scope}. Must be one of: ${VALID_INSTALLABLE_SCOPES.join(', ')}.`,
    )
  }
  if (options.config && options.config.length > 0) {
    // #392 (2.1.337): Refuse `--config` options BEFORE prompting/writing for an
    // org-blocked plugin.
    const blockedRefusal = getOrgBlockedPluginRefusal(plugin)
    if (blockedRefusal !== null) {
      if (options.json) {
        const { printPluginCliJsonLine } = await import(
          '../../utils/plugins/pluginAcceptCommand.js'
        )
        await printPluginCliJsonLine({
          command: 'install',
          outcome: 'failed',
          plugin,
          scope,
          message: blockedRefusal,
        })
        await drainAndExit(1)
      }
      return cliError(formatCliError(blockedRefusal))
    }
  }

  // _PROTO_* routes to PII-tagged plugin_name/marketplace_name BQ columns.
  // Unredacted plugin arg was previously logged to general-access
  // additional_metadata for all users — dropped in favor of the privileged
  // column route. marketplace may be undefined (fires before resolution).
  const { name, marketplace } = parsePluginIdentifier(plugin)
  logEvent('tengu_plugin_install_command', {
    _PROTO_plugin_name: name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    ...(marketplace && {
      _PROTO_marketplace_name:
        marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    }),
    scope: scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  // densable ftm/DCv — command-source consent before materialize
  let shownCommand:
    | import('../../utils/plugins/pluginAcceptCommand.js').MarketplaceShownCommand
    | undefined
  const { announceCommandSourceForInstall } = await import(
    '../../utils/plugins/pluginCommandSource.js'
  )
  const consent = await announceCommandSourceForInstall(plugin, {
    yes: options.yes === true,
    acceptCommand: options.acceptCommand,
    scope: scope as 'user' | 'project' | 'local',
    onShown: shown => {
      shownCommand = shown
    },
  })
  if (consent?.kind === 'accepted') {
    shownCommand = undefined
  }
  if (consent?.kind === 'declined') {
    if (options.json) {
      const { printPluginCliJsonLine, withShownCommandSha256 } = await import(
        '../../utils/plugins/pluginAcceptCommand.js'
      )
      await printPluginCliJsonLine({
        command: 'install',
        outcome: 'failed',
        plugin,
        scope,
        message: 'Aborted.',
        failureCode: 'command_source_declined',
        shownCommand: shownCommand
          ? withShownCommandSha256(shownCommand)
          : undefined,
      })
    }
    console.log('Aborted.')
    await drainAndExit(1)
  }

  // densable 2.1.238 #3 — catalog entry headersHelper confirm before install
  const {
    announceEntryHeadersHelperForInstall,
    ENTRY_HELPER_INSTALL_ABORT_MESSAGE,
  } = await import('../../utils/plugins/marketplaceHeadersHelper.js')
  const headersHelperConsent = await announceEntryHeadersHelperForInstall(
    plugin,
    {
      yes: options.yes === true,
      acceptCommand: options.acceptCommand,
      onShown: shown => {
        shownCommand = shown
      },
    },
  )
  if (headersHelperConsent?.kind === 'accepted') {
    shownCommand = undefined
  }
  // SEA Oyw: Vgh declined|unconfirmed → abort copy (not command-source
  // `Aborted.`). Se("cli_plugin_install", entry_helper_*) is not ported.
  if (
    headersHelperConsent?.kind === 'declined' ||
    headersHelperConsent?.kind === 'unconfirmed'
  ) {
    if (options.json) {
      const { printPluginCliJsonLine, withShownCommandSha256 } = await import(
        '../../utils/plugins/pluginAcceptCommand.js'
      )
      await printPluginCliJsonLine({
        command: 'install',
        outcome: 'failed',
        plugin,
        scope,
        message: ENTRY_HELPER_INSTALL_ABORT_MESSAGE,
        failureCode:
          headersHelperConsent.kind === 'declined'
            ? 'entry_helper_declined'
            : 'entry_helper_unconfirmed',
        shownCommand: shownCommand
          ? withShownCommandSha256(shownCommand)
          : undefined,
      })
    }
    console.log(ENTRY_HELPER_INSTALL_ABORT_MESSAGE)
    await drainAndExit(1)
  }

  const configEntries = Array.isArray(options.config)
    ? options.config
    : undefined
  await installPlugin(
    plugin,
    scope as 'user' | 'project' | 'local',
    configEntries,
    consent?.kind === 'accepted' ? consent.grantKey : undefined,
    headersHelperConsent?.kind === 'accepted'
      ? {
          command: headersHelperConsent.command,
          archiveUrl: headersHelperConsent.archiveUrl,
        }
      : undefined,
    { json: options.json, scope, shownCommand },
  )
  await drainSettingsWrites().catch(() => {})
}

// plugin uninstall (lines 5738–5769)
export async function pluginUninstallHandler(
  plugin: string,
  options: {
    scope?: string
    cowork?: boolean
    keepData?: boolean
    prune?: boolean
    yes?: boolean
    json?: boolean
  },
): Promise<void> {
  if (options.prune && options.json) {
    return cliError('--json cannot be used with --prune')
  }
  if (options.cowork) setUseCoworkPlugins(true)
  const scope = options.scope || 'user'
  if (options.cowork && scope !== 'user') {
    cliError('--cowork can only be used with user scope')
  }
  if (
    !VALID_INSTALLABLE_SCOPES.includes(
      scope as (typeof VALID_INSTALLABLE_SCOPES)[number],
    )
  ) {
    cliError(
      `Invalid scope: ${scope}. Must be one of: ${VALID_INSTALLABLE_SCOPES.join(', ')}.`,
    )
  }
  const { name, marketplace } = parsePluginIdentifier(plugin)
  logEvent('tengu_plugin_uninstall_command', {
    _PROTO_plugin_name: name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    ...(marketplace && {
      _PROTO_marketplace_name:
        marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    }),
    scope: scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  await uninstallPlugin(
    plugin,
    scope as 'user' | 'project' | 'local',
    options.keepData,
    { json: options.json, scope },
  )
  if (options.prune) {
    const { runPluginPrune } = await import('./pluginPrune.js')
    const pruneMsg = await runPluginPrune(
      scope as 'user' | 'project' | 'local',
      { yes: options.yes },
    )
    printCli(pruneMsg)
  }
  await drainSettingsWrites().catch(() => {})
}

// plugin enable (lines 5783–5818)
export async function pluginEnableHandler(
  plugin: string,
  options: { scope?: string; cowork?: boolean; json?: boolean },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  let scope: (typeof VALID_INSTALLABLE_SCOPES)[number] | undefined
  if (options.scope) {
    if (
      !VALID_INSTALLABLE_SCOPES.includes(
        options.scope as (typeof VALID_INSTALLABLE_SCOPES)[number],
      )
    ) {
      cliError(
        `Invalid scope "${options.scope}". Valid scopes: ${VALID_INSTALLABLE_SCOPES.join(', ')}`,
      )
    }
    scope = options.scope as (typeof VALID_INSTALLABLE_SCOPES)[number]
  }
  if (options.cowork && scope !== undefined && scope !== 'user') {
    cliError('--cowork can only be used with user scope')
  }

  // --cowork always operates at user scope
  if (options.cowork && scope === undefined) {
    scope = 'user'
  }

  const { name, marketplace } = parsePluginIdentifier(plugin)
  logEvent('tengu_plugin_enable_command', {
    _PROTO_plugin_name: name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    ...(marketplace && {
      _PROTO_marketplace_name:
        marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    }),
    scope: (scope ??
      'auto') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  await enablePlugin(plugin, scope, { json: options.json, scope })
  await drainSettingsWrites().catch(() => {})
}

// plugin disable (lines 5833–5902)
export async function pluginDisableHandler(
  plugin: string | undefined,
  options: { scope?: string; cowork?: boolean; all?: boolean; json?: boolean },
): Promise<void> {
  if (options.all && plugin) {
    cliError('Cannot use --all with a specific plugin')
  }

  if (!options.all && !plugin) {
    cliError('Please specify a plugin name or use --all to disable all plugins')
  }

  if (options.cowork) setUseCoworkPlugins(true)

  if (options.all) {
    if (options.scope) {
      cliError('Cannot use --scope with --all')
    }

    // No _PROTO_plugin_name here — --all disables all plugins.
    // Distinguishable from the specific-plugin branch by plugin_name IS NULL.
    logEvent('tengu_plugin_disable_command', {})

    await disableAllPlugins({ json: options.json })
    await drainSettingsWrites().catch(() => {})
    return
  }

  let scope: (typeof VALID_INSTALLABLE_SCOPES)[number] | undefined
  if (options.scope) {
    if (
      !VALID_INSTALLABLE_SCOPES.includes(
        options.scope as (typeof VALID_INSTALLABLE_SCOPES)[number],
      )
    ) {
      cliError(
        `Invalid scope "${options.scope}". Valid scopes: ${VALID_INSTALLABLE_SCOPES.join(', ')}`,
      )
    }
    scope = options.scope as (typeof VALID_INSTALLABLE_SCOPES)[number]
  }
  if (options.cowork && scope !== undefined && scope !== 'user') {
    cliError('--cowork can only be used with user scope')
  }

  // --cowork always operates at user scope
  if (options.cowork && scope === undefined) {
    scope = 'user'
  }

  const { name, marketplace } = parsePluginIdentifier(plugin!)
  logEvent('tengu_plugin_disable_command', {
    _PROTO_plugin_name: name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    ...(marketplace && {
      _PROTO_marketplace_name:
        marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    }),
    scope: (scope ??
      'auto') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  await disablePlugin(plugin!, scope, { json: options.json, scope })
  await drainSettingsWrites().catch(() => {})
}

// plugin update (lines 5918–5948)
// densable 2.1.229 #4: -y/--yes + ptm command-source consent via updatePluginCli
export async function pluginUpdateHandler(
  plugin: string,
  options: {
    scope?: string
    cowork?: boolean
    yes?: boolean
    json?: boolean
    acceptCommand?: string
  },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  const { name, marketplace } = parsePluginIdentifier(plugin)
  logEvent('tengu_plugin_update_command', {
    _PROTO_plugin_name: name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    ...(marketplace && {
      _PROTO_marketplace_name:
        marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    }),
  })

  let scope: (typeof VALID_UPDATE_SCOPES)[number] = 'user'
  if (options.scope) {
    if (
      !VALID_UPDATE_SCOPES.includes(
        options.scope as (typeof VALID_UPDATE_SCOPES)[number],
      )
    ) {
      cliError(
        `Invalid scope "${options.scope}". Valid scopes: ${VALID_UPDATE_SCOPES.join(', ')}`,
      )
    }
    scope = options.scope as (typeof VALID_UPDATE_SCOPES)[number]
  }
  if (options.cowork && scope !== 'user') {
    cliError('--cowork can only be used with user scope')
  }

  // densable 2.1.238 nyh — disclosure+confirm lives on updatePluginCli
  // (explicit:!0 + onEntryHelperDisclosure). Do not pre-prompt here.
  await updatePluginCli(plugin, scope, {
    yes: options.yes === true,
    json: options.json,
    acceptCommand: options.acceptCommand,
  })
  await drainSettingsWrites().catch(() => {})
}

/**
 * #914 (official v3a): when `claude plugin details <name>@builtin` is not found,
 * point to `/plugin` (Installed tab) rather than `claude plugin list` (which
 * never shows built-in plugins).
 */
export function formatPluginDetailsNotFoundMessage(pluginArg: string): string {
  const { marketplace } = parsePluginIdentifier(pluginArg)
  const hint =
    marketplace === 'builtin'
      ? "Built-in plugins don't appear in `claude plugin list`. To see the ones available in a session, run /plugin in Claude Code and open the Installed tab."
      : 'Run `claude plugin list` to see installed plugins, or pass --plugin-dir <path> to load one from disk.'
  return `Plugin "${Io(pluginArg)}" not found. ${hint}`
}

export type PluginDetailsComponentInventory = {
  skills: string[]
  commands: string[]
  agents: string[]
  hooks: string[]
  mcpServers: string[]
  lspServers: string[]
}

async function readAgentNameFromMarkdownFile(
  filePath: string,
): Promise<string> {
  try {
    const content = await readFile(filePath, 'utf-8')
    const { frontmatter } = parseFrontmatter(content, filePath)
    if (
      typeof frontmatter.name === 'string' &&
      frontmatter.name.trim().length > 0
    ) {
      return frontmatter.name.trim()
    }
  } catch {
    // fallback to file basename
  }
  return basename(filePath, '.md')
}

async function collectAgentsFromPath(
  pluginRoot: string,
  targetPath: string,
  out: Set<string>,
): Promise<void> {
  const resolvedRoot = resolve(pluginRoot)
  const resolvedTarget = resolve(pluginRoot, targetPath)
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(resolvedRoot + sep)
  ) {
    return
  }
  try {
    const targetStat = await stat(resolvedTarget)
    if (targetStat.isFile() && resolvedTarget.endsWith('.md')) {
      out.add(await readAgentNameFromMarkdownFile(resolvedTarget))
    } else if (targetStat.isDirectory()) {
      const entries = await readdir(resolvedTarget, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.md')) {
          out.add(
            await readAgentNameFromMarkdownFile(
              join(resolvedTarget, entry.name),
            ),
          )
        }
      }
    }
  } catch {
    // path absent or unreadable
  }
}

/**
 * Official 2.1.334 (#486): collect component inventory for `claude plugin details`,
 * including agents that `plugin.json` names by file (string or string[]) as well
 * as the default `agents/` directory.
 */
export async function collectPluginDetailsComponents(
  plugin: Pick<
    LoadedPlugin,
    'path' | 'manifest' | 'agentsPath' | 'agentsPaths' | 'hooksConfig'
  >,
): Promise<PluginDetailsComponentInventory> {
  const skills = new Set<string>()
  const commands = new Set<string>()
  const agents = new Set<string>()
  const hooks = new Set<string>()
  const mcpServers = new Set<string>()
  const lspServers = new Set<string>()

  // Default skills/ directory
  try {
    const entries = await readdir(join(plugin.path, 'skills'), {
      withFileTypes: true,
    })
    for (const entry of entries) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        try {
          await stat(join(plugin.path, 'skills', entry.name, 'SKILL.md'))
          skills.add(entry.name)
        } catch {
          // ignore folders without SKILL.md
        }
      }
    }
  } catch {
    // no skills/ dir
  }

  // Default commands/ directory
  try {
    const entries = await readdir(join(plugin.path, 'commands'), {
      withFileTypes: true,
    })
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        commands.add(basename(entry.name, '.md'))
      }
    }
  } catch {
    // no commands/ dir
  }

  // Agents: default agents/ directory + agentsPath + agentsPaths + manifest.agents (file or dir)
  const agentLocations: string[] = []
  if (plugin.agentsPath) agentLocations.push(plugin.agentsPath)
  else agentLocations.push('agents')
  if (plugin.agentsPaths) {
    agentLocations.push(...plugin.agentsPaths)
  }
  const manifestAgents = plugin.manifest.agents
  if (typeof manifestAgents === 'string') {
    agentLocations.push(manifestAgents)
  } else if (Array.isArray(manifestAgents)) {
    for (const item of manifestAgents) {
      if (typeof item === 'string') agentLocations.push(item)
    }
  }
  for (const loc of agentLocations) {
    await collectAgentsFromPath(plugin.path, loc, agents)
  }

  // Hooks
  if (plugin.hooksConfig) {
    for (const eventName of Object.keys(plugin.hooksConfig)) {
      hooks.add(eventName)
    }
  }
  if (
    plugin.manifest.hooks &&
    typeof plugin.manifest.hooks === 'object' &&
    !Array.isArray(plugin.manifest.hooks)
  ) {
    for (const eventName of Object.keys(plugin.manifest.hooks)) {
      hooks.add(eventName)
    }
  }

  // MCP servers
  if (
    plugin.manifest.mcpServers &&
    typeof plugin.manifest.mcpServers === 'object' &&
    !Array.isArray(plugin.manifest.mcpServers)
  ) {
    for (const serverName of Object.keys(plugin.manifest.mcpServers)) {
      mcpServers.add(serverName)
    }
  }

  // LSP servers
  if (
    plugin.manifest.lspServers &&
    typeof plugin.manifest.lspServers === 'object' &&
    !Array.isArray(plugin.manifest.lspServers)
  ) {
    for (const serverName of Object.keys(plugin.manifest.lspServers)) {
      lspServers.add(serverName)
    }
  }

  return {
    skills: [...skills].sort(),
    commands: [...commands].sort(),
    agents: [...agents].sort(),
    hooks: [...hooks].sort(),
    mcpServers: [...mcpServers].sort(),
    lspServers: [...lspServers].sort(),
  }
}

export async function pluginDetailsHandler(
  name: string,
  options: { json?: boolean; cowork?: boolean },
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  logEvent('tengu_plugin_details_command', {})
  const { enabled, disabled } = await loadAllPlugins()
  const { name: parsedName, marketplace } = parsePluginIdentifier(name)
  const target = marketplace ? `${parsedName}@${marketplace}` : parsedName
  const found = [...enabled, ...disabled].find(plugin =>
    marketplace ? plugin.source === target : plugin.name === target,
  )
  if (!found) {
    const msg = formatPluginDetailsNotFoundMessage(name)
    if (options.json) {
      await cliErrorDrained(msg)
    } else {
      console.error(re(msg))
      await drainAndExit(1)
    }
    return
  }
  const components = await collectPluginDetailsComponents(found)
  if (options.json) {
    await cliOkDrained(
      jsonStringify(
        {
          plugin: found.name,
          source: found.source,
          version: found.manifest.version,
          description: found.manifest.description,
          enabled: found.enabled,
          components,
        },
        null,
        2,
      ),
    )
    return
  }
  printCli(
    `${found.name}${found.manifest.version ? ` (${found.manifest.version})` : ''}`,
  )
  if (found.manifest.description) {
    printCli(found.manifest.description)
  }
  printCli(`  Source: ${found.source}`)
  printCli('')
  printCli('Component inventory')
  const skillAndCmdNames = [
    ...new Set([...components.skills, ...components.commands]),
  ].sort()
  const rows: Array<[string, string[]]> = [
    ['Skills', skillAndCmdNames],
    ['Agents', components.agents],
    ['Hooks', components.hooks],
    ['MCP servers', components.mcpServers],
    ['LSP servers', components.lspServers],
  ]
  for (const [label, items] of rows) {
    printCli(
      `  ${label} (${items.length})${items.length > 0 ? `  ${items.join(', ')}` : ''}`,
    )
  }
  await drainAndExit(0)
}

/**
 * #1960 (official `S3a`): Format human-facing message for
 * `claude plugin restore-set-aside <plugin> [--discard]`.
 */
export function formatRestoreSetAsideResultMessage(
  plugin: string,
  result: SetAsideRestoreResult,
  discard: boolean,
): { ok: boolean; message: string } {
  if (result.failed !== undefined) {
    return {
      ok: false,
      message:
        result.failed === 'settings'
          ? 'Your user settings file could not be changed, so nothing was restored or discarded. Try again once it can be.'
          : 'Secure storage could not be fully read or changed, so some stored secrets may not have been restored or discarded. Try again where it can be, such as on the machine itself if your keychain is locked over SSH.',
    }
  }
  if (result.options + result.secrets === 0) {
    return {
      ok: true,
      message: `No options or secrets are set aside for ${plugin}.`,
    }
  }
  if (discard) {
    return {
      ok: true,
      message: `Discarded the options and secrets set aside for ${plugin}.`,
    }
  }
  return {
    ok: true,
    message: `Restored the options and secrets set aside for ${plugin}. Any plugin installed under that id can read them. What it saved in its data folder is not moved: \`claude plugin list\` says where that is.`,
  }
}

/**
 * #1960 (official `S3a`): `claude plugin restore-set-aside <plugin> [--discard]`.
 * Restores (or discards) plugin options and secrets set aside when a managed
 * `extraKnownMarketplaces` declaration replaced an undeclared source.
 */
export async function pluginRestoreSetAsideHandler(
  plugin: string,
  options: { discard?: boolean; cowork?: boolean } = {},
): Promise<void> {
  if (options.cowork) setUseCoworkPlugins(true)
  const discard = options.discard === true
  logEvent('tengu_plugin_restore_set_aside_command', { discard })
  const result = await restoreSetAsidePluginOptionsAndSecrets(plugin, {
    discard,
  })
  const formatted = formatRestoreSetAsideResultMessage(plugin, result, discard)
  if (!formatted.ok) {
    console.error(re(formatted.message))
    await drainAndExit(1)
    return
  }
  printCli(re(formatted.message))
  await drainAndExit(0)
}

export {
  CHILD_ARGV_LENGTH,
  LATE_TURNS,
  PLUGIN_TEST_USAGE,
  REPORT_MARK,
  discoverPluginTestFiles,
  formatTestFileReport,
  formatTestStack,
  isTeardownError,
  parseChildReport,
  pluginTestFormOf,
  pluginTestMain,
  runChild,
  runPluginTestFiles,
  type PluginTestCaseResult,
  type PluginTestFileReport,
  type PluginTestForm,
} from '../../services/plugins/pluginTestRunner.js'

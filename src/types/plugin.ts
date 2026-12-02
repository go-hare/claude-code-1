import type { LspServerConfig } from '../services/lsp/types.js'
import type { McpServerConfig } from '../services/mcp/types.js'
import type { BundledSkillDefinition } from '../skills/bundledSkills.js'
import type {
  CommandMetadata,
  PluginAuthor,
  PluginManifest,
  PluginMonitorConfig,
} from '../utils/plugins/schemas.js'
import type { MarketplaceSource } from '../utils/plugins/schemas.js'
import type { HooksSettings } from '../utils/settings/types.js'

export type { PluginAuthor, PluginManifest, CommandMetadata }

/**
 * Official 2.1.333 (#158): Built-in plugin group categories shown in the `/plugin` Built-in tab.
 */
export type BuiltinPluginCategory =
  | 'interface'
  | 'commands'
  | 'model-input'
  | 'skills-and-agents'
  | 'notices'
  | 'background'
  | 'security'
  | 'other'

/**
 * Definition for a built-in plugin that ships with the CLI.
 * Built-in plugins appear in the /plugin UI and can be enabled/disabled by
 * users (persisted to user settings).
 */
export type BuiltinPluginDefinition = {
  /** Plugin name (used in `{name}@builtin` identifier) */
  name: string
  /** Plain human-readable display name shown in `/plugin` (Official 2.1.333 #158 / #335) */
  displayName?: string
  /** Short one-line summary shown next to the plugin name in `/plugin` Built-in tab */
  summary?: string
  /** Grouping category for the `/plugin` Built-in tab */
  category?: BuiltinPluginCategory
  /** Description shown in the /plugin UI */
  description: string
  /** Optional version string */
  version?: string
  /** Skills provided by this plugin */
  skills?: BundledSkillDefinition[]
  /** Hooks provided by this plugin */
  hooks?: HooksSettings
  /** MCP servers provided by this plugin */
  mcpServers?: Record<string, McpServerConfig>
  /** Whether this plugin is available (e.g. based on system capabilities). Unavailable plugins are hidden entirely. */
  isAvailable?: () => boolean
  /** Default enabled state before the user sets a preference (defaults to true) */
  defaultEnabled?: boolean
  /**
   * densable uS `enabledFromPolicyOnly` — PZ reads policySettings.enabledPlugins
   * for this builtin (not the merged user map).
   */
  enabledFromPolicyOnly?: boolean
  /**
   * densable uS `enabledFromTrustedSettingsOnly` — PZ reads trusted user
   * settings (host: same user enabledPlugins map; do not invent avn).
   */
  enabledFromTrustedSettingsOnly?: boolean
  /** densable builtin `userConfig` — same shape as plugin.json userConfig. */
  userConfig?: PluginManifest['userConfig']
  /**
   * densable uS `hooksModule` — gold FU `{module,scan,files}` or `{module,folder}`.
   * Never export minify `FU`/`uS`.
   */
  hooksModule?:
    | {
        module: { register: (...args: unknown[]) => unknown }
        scan: unknown
        files: Readonly<Record<string, string>>
      }
    | {
        module: { register: (...args: unknown[]) => unknown }
        folder: string
      }
}

export type PluginRepository = {
  url: string
  branch: string
  lastUpdated?: string
  commitSha?: string
}

export type PluginConfig = {
  repositories: Record<string, PluginRepository>
}

export type LoadedPlugin = {
  name: string
  manifest: PluginManifest
  path: string
  source: string
  repository: string // Repository identifier, usually same as source
  enabled?: boolean
  isBuiltin?: boolean // true for built-in plugins that ship with the CLI
  /** Official 2.1.333 (#158): plain display name / summary / category for built-in plugins */
  displayName?: string
  summary?: string
  category?: BuiltinPluginCategory
  /**
   * densable 2.1.246 hyo / sun — claude.ai sync `installation_preference`.
   * `required` / `auto_install` → telemetry `enabled_via=admin-install`.
   */
  installationPreference?: 'required' | 'auto_install'
  /**
   * densable 2.1.246 sun / Nsn — real marketplace for synced plugins.
   * Session telemetry uses this instead of the `@synced` repository suffix.
   */
  marketplaceName?: string
  /**
   * densable 2.1.246 `Fo="server_plugin_id"` — `plugin_[A-Za-z0-9]{1,64}`.
   */
  serverPluginId?: string
  sha?: string // Git commit SHA for version pinning (from marketplace entry source)
  commandsPath?: string
  commandsPaths?: string[] // Additional command paths from manifest
  commandsMetadata?: Record<string, CommandMetadata> // Metadata for named commands from object-mapping format
  agentsPath?: string
  agentsPaths?: string[] // Additional agent paths from manifest
  skillsPath?: string
  skillsPaths?: string[] // Additional skill paths from manifest
  outputStylesPath?: string
  outputStylesPaths?: string[] // Additional output style paths from manifest
  /** densable `p()` persistent surfaces — skip disuse tips. */
  themesPath?: string
  themesPaths?: string[]
  monitors?: PluginMonitorConfig[]
  workflowsPath?: string
  workflowsPaths?: string[]
  hooksConfig?: HooksSettings
  mcpServers?: Record<string, McpServerConfig>
  /**
   * densable `skipMcpDiscovery` — set by `--plugin-dir-no-mcp` session plugins.
   * When true, the engine must not read this plugin's `.mcp.json` / MCPB
   * (caller owns its MCP connections).
   */
  skipMcpDiscovery?: boolean
  lspServers?: Record<string, LspServerConfig>
  settings?: Record<string, unknown>
  /**
   * densable Lh — builtin hooks register path (`folder` overlay or leftoverVo).
   */
  modulePath?: string
  /**
   * densable marketplace source of the catalog this plugin was loaded from.
   * `Ejo` uses it to decide whether a managed plugin is seated.
   */
  marketplaceSource?: MarketplaceSource
  /**
   * densable `readInPlace` — true when the plugin is read from the marketplace
   * folder itself, not a cache / archive / seed copy.
   */
  readInPlace?: boolean
}

export type PluginComponent =
  | 'commands'
  | 'agents'
  | 'skills'
  | 'hooks'
  | 'output-styles'
  | 'monitors'

/**
 * Discriminated union of plugin error types.
 * Each error type has specific contextual data for better debugging and user guidance.
 *
 * This replaces the previous string-based error matching approach with type-safe
 * error handling that can't break when error messages change.
 *
 * IMPLEMENTATION STATUS:
 * Currently used in production (2 types):
 * - generic-error: Used for various plugin loading failures
 * - plugin-not-found: Used when plugin not found in marketplace
 *
 * Planned for future use (10 types - see TODOs in pluginLoader.ts):
 * - path-not-found, git-auth-failed, git-timeout, network-error
 * - manifest-parse-error, manifest-validation-error
 * - marketplace-not-found, marketplace-load-failed
 * - mcp-config-invalid, hook-load-failed, component-load-failed
 *
 * These unused types support UI formatting and provide a clear roadmap for
 * improving error specificity. They can be incrementally implemented as
 * error creation sites are refactored.
 */
export type PluginError =
  | {
      type: 'path-traversal'
      source: string
      plugin?: string
      path: string
      component: PluginComponent
    }
  | {
      type: 'path-not-found'
      source: string
      plugin?: string
      path: string
      component: PluginComponent
      /** densable Zpf `S` — omitted for plain ENOENT */
      errno?: string
    }
  | {
      type: 'git-auth-failed'
      source: string
      plugin?: string
      gitUrl: string
      authType: 'ssh' | 'https'
    }
  | {
      type: 'git-timeout'
      source: string
      plugin?: string
      gitUrl: string
      operation: 'clone' | 'pull'
    }
  | {
      type: 'network-error'
      source: string
      plugin?: string
      url: string
      details?: string
    }
  | {
      type: 'manifest-parse-error'
      source: string
      plugin?: string
      manifestPath: string
      parseError: string
    }
  | {
      type: 'manifest-validation-error'
      source: string
      plugin?: string
      manifestPath: string
      validationErrors: string[]
      path?: string
    }
  | {
      type: 'plugin-not-found'
      source: string
      pluginId: string
      marketplace: string
    }
  | {
      type: 'marketplace-not-found'
      source: string
      marketplace: string
      availableMarketplaces: string[]
    }
  | {
      type: 'marketplace-load-failed'
      source: string
      marketplace: string
      reason: string
      catalogReadFailed?: boolean
    }
  | {
      type: 'mcp-config-invalid'
      source: string
      plugin: string
      serverName: string
      validationError: string
    }
  | {
      type: 'mcp-server-suppressed-duplicate'
      source: string
      plugin: string
      serverName: string
      duplicateOf: string
    }
  | {
      type: 'lsp-config-invalid'
      source: string
      plugin: string
      serverName: string
      validationError: string
    }
  | {
      type: 'hook-load-failed'
      source: string
      plugin: string
      hookPath: string
      reason: string
    }
  | {
      type: 'component-load-failed'
      source: string
      plugin: string
      component: PluginComponent
      path: string
      reason: string
    }
  | {
      type: 'mcpb-download-failed'
      source: string
      plugin: string
      url: string
      reason: string
    }
  | {
      type: 'mcpb-extract-failed'
      source: string
      plugin: string
      mcpbPath: string
      reason: string
    }
  | {
      type: 'mcpb-invalid-manifest'
      source: string
      plugin: string
      mcpbPath: string
      validationError: string
    }
  | {
      type: 'lsp-config-invalid'
      source: string
      plugin: string
      serverName: string
      validationError: string
    }
  | {
      type: 'lsp-server-start-failed'
      source: string
      plugin: string
      serverName: string
      reason: string
    }
  | {
      type: 'lsp-server-crashed'
      source: string
      plugin: string
      serverName: string
      exitCode: number | null
      signal?: string
    }
  | {
      type: 'lsp-request-timeout'
      source: string
      plugin: string
      serverName: string
      method: string
      timeoutMs: number
    }
  | {
      type: 'lsp-request-failed'
      source: string
      plugin: string
      serverName: string
      method: string
      error: string
    }
  | {
      type: 'marketplace-blocked-by-policy'
      source: string
      plugin?: string
      marketplace: string
      blockedByBlocklist?: boolean // true if blocked by blockedMarketplaces, false if not in strictKnownMarketplaces
      allowedSources: string[] // Formatted source strings (e.g., "github:owner/repo")
    }
  | {
      type: 'dependency-unsatisfied'
      source: string
      plugin: string
      dependency: string
      reason: 'not-enabled' | 'not-found'
    }
  | {
      type: 'plugin-cache-miss'
      source: string
      plugin: string
      installPath: string
    }
  | {
      /** Official 2.1.323 #2038 — plugin enabled only in project settings and not installed */
      type: 'plugin-not-installed'
      source: string
      plugin: string
      seedHasOtherVersion?: boolean
      registryReadFailed?: boolean
      loadsOnFullLoad?: boolean
      installedListHeldNote?: string
    }
  | {
      /** Official 2.1.323 #1965 — plugin engines["claude-code"] range not satisfied */
      type: 'engine-range-unsatisfied'
      source: string
      plugin: string
      miss: PluginEngineRangeMiss
    }
  | {
      /** Official 2.1.323 #1965 — autoupdate skipped because new version is outside engines["claude-code"] */
      type: 'autoupdate-blocked-by-engine-range'
      source: string
      plugin: string
      heldAt?: string
      newVersion?: string
      miss: PluginEngineRangeMiss
    }
  | {
      type: 'generic-error'
      source: string
      plugin?: string
      error: string
      orphan?: boolean
      guardHookRefused?: boolean
    }
  | {
      /** densable `synced-plugin-shadowed` — local copy wins over claude.ai */
      type: 'synced-plugin-shadowed'
      source: string
      shadowedBy: string
      orphan?: boolean
    }

/** Official 2.1.323 #1965 — unsatisfied `engines["claude-code"]` version miss metadata. */
export type PluginEngineRangeMiss = {
  range: string
  claudeCodeVersion: string
  newerClaudeCodeMayFit: boolean
}

/** densable Zpf / JAi warning row (folder-shadowed, ineffective-disable, version-list-not-enabled, …). */
export type PluginWarning = {
  type: string
  source?: string
  warning?: string
  plugin?: string
  component?: string
  folderPath?: string
  manifestFields?: string[]
  statedText?: string
  miss?: PluginEngineRangeMiss
  overriddenBy?: string
}

export type PluginLoadResult = {
  enabled: LoadedPlugin[]
  disabled: LoadedPlugin[]
  errors: PluginError[]
  /** densable c2 `h` — Zpf / JAi warnings */
  warnings?: PluginWarning[]
}

/**
 * leftover N0 — `claude plugin enable <src>`, null when source is not a ref.
 */
export function formatPluginEnableCommand(source: string): string | null {
  if (!/^[\w@./:-]+$/.test(source)) return null
  return `claude plugin enable ${source}`
}

/** densable leftover xpS — short shadowed status. */
export function formatSyncedPluginShadowedStatus(
  source: string,
  shadowedBy: string,
): string {
  return `Synced plugin "${source}" is shadowed by local "${shadowedBy}"`
}

/**
 * densable Dhe / leftover RpS — `To use the claude.ai copy instead…`
 * Official: `t = N0("plugin enable", e.source)`.
 */
export function formatSyncedPluginShadowedMessage(
  source: string,
  shadowedBy: string,
): string {
  const cmd = formatPluginEnableCommand(source)
  return cmd
    ? `To use the claude.ai copy instead, run \`${cmd}\`, then disable or remove "${shadowedBy}"`
    : `To use the claude.ai copy instead, enable it from /plugin, then disable or remove "${shadowedBy}"`
}

export function getPluginErrorMessage(error: PluginError): string {
  switch (error.type) {
    case 'generic-error':
      return error.error
    case 'synced-plugin-shadowed':
      return formatSyncedPluginShadowedMessage(error.source, error.shadowedBy)
    case 'path-traversal':
      return `Path escapes plugin directory: ${error.path} (${error.component})`
    case 'path-not-found':
      return `Path not found: ${error.path} (${error.component})`
    case 'git-auth-failed':
      return `Git authentication failed (${error.authType}): ${error.gitUrl}`
    case 'git-timeout':
      return `Git ${error.operation} timeout: ${error.gitUrl}`
    case 'network-error':
      return `Network error: ${error.url}${error.details ? ` - ${error.details}` : ''}`
    case 'manifest-parse-error':
      return `Manifest parse error: ${error.parseError}`
    case 'manifest-validation-error':
      return `Manifest validation failed: ${error.validationErrors.join(', ')}`
    case 'plugin-not-found':
      return `Plugin ${error.pluginId} not found in marketplace ${error.marketplace}`
    case 'marketplace-not-found':
      return `Marketplace ${error.marketplace} not found`
    case 'marketplace-load-failed':
      return `Marketplace ${error.marketplace} failed to load: ${error.reason}`
    case 'mcp-config-invalid':
      return `MCP server ${error.serverName} invalid: ${error.validationError}`
    case 'mcp-server-suppressed-duplicate': {
      const dup = error.duplicateOf.startsWith('plugin:')
        ? `server provided by plugin "${error.duplicateOf.split(':')[1] ?? '?'}"`
        : `already-configured "${error.duplicateOf}"`
      return `MCP server "${error.serverName}" skipped — same command/URL as ${dup}`
    }
    case 'hook-load-failed':
      return `Hook load failed: ${error.reason}`
    case 'component-load-failed':
      return `${error.component} load failed from ${error.path}: ${error.reason}`
    case 'mcpb-download-failed':
      return `Failed to download MCPB from ${error.url}: ${error.reason}`
    case 'mcpb-extract-failed':
      return `Failed to extract MCPB ${error.mcpbPath}: ${error.reason}`
    case 'mcpb-invalid-manifest':
      return `MCPB manifest invalid at ${error.mcpbPath}: ${error.validationError}`
    case 'lsp-config-invalid':
      return `Plugin "${error.plugin}" has invalid LSP server config for "${error.serverName}": ${error.validationError}`
    case 'lsp-server-start-failed':
      return `Plugin "${error.plugin}" failed to start LSP server "${error.serverName}": ${error.reason}`
    case 'lsp-server-crashed':
      if (error.signal) {
        return `Plugin "${error.plugin}" LSP server "${error.serverName}" crashed with signal ${error.signal}`
      }
      return `Plugin "${error.plugin}" LSP server "${error.serverName}" crashed with exit code ${error.exitCode ?? 'unknown'}`
    case 'lsp-request-timeout':
      return `Plugin "${error.plugin}" LSP server "${error.serverName}" timed out on ${error.method} request after ${error.timeoutMs}ms`
    case 'lsp-request-failed':
      return `Plugin "${error.plugin}" LSP server "${error.serverName}" ${error.method} request failed: ${error.error}`
    case 'marketplace-blocked-by-policy':
      if (error.blockedByBlocklist) {
        return `Marketplace '${error.marketplace}' is blocked by enterprise policy`
      }
      return `Marketplace '${error.marketplace}' is not in the allowed marketplace list`
    case 'dependency-unsatisfied': {
      const hint =
        error.reason === 'not-enabled'
          ? 'disabled — enable it or remove the dependency'
          : 'not found in any configured marketplace'
      return `Dependency "${error.dependency}" is ${hint}`
    }
    case 'plugin-cache-miss':
      return `Plugin "${error.plugin}" not cached at ${error.installPath} — run /plugin to refresh`
    case 'plugin-not-installed': {
      if (error.installedListHeldNote) {
        return `Plugin "${error.plugin}" is enabled in project settings, but whether it is installed could not be checked. ${error.installedListHeldNote}`
      }
      const installCmd = /^[\w@./:-]+$/.test(error.source)
        ? `claude plugin install ${error.source} --scope project`
        : null
      return installCmd
        ? `Plugin "${error.plugin}" is enabled in project settings but isn't installed — run \`${installCmd}\``
        : `Plugin "${error.plugin}" is enabled in project settings but isn't installed — install it at project scope (from /plugin or claude plugin install)`
    }
    case 'engine-range-unsatisfied': {
      const hint = error.miss.newerClaudeCodeMayFit
        ? 'Run `claude update`'
        : 'A newer version of the plugin may fit'
      return `Plugin "${error.plugin}" needs Claude Code ${error.miss.range}, this is ${error.miss.claudeCodeVersion}. ${hint}`
    }
    case 'autoupdate-blocked-by-engine-range': {
      const hint = error.miss.newerClaudeCodeMayFit
        ? 'Run `claude update`'
        : 'A newer version of the plugin may fit'
      const versionDesc = error.newVersion
        ? `Update to ${error.newVersion}`
        : 'Update'
      return `${versionDesc} for "${error.plugin}" needs Claude Code ${error.miss.range}, this is ${error.miss.claudeCodeVersion}. ${hint}`
    }
  }
}

/** Official 2.1.323 #2211 (`NNo`): deprecation message for plugin `agent` setting. */
export const PLUGIN_AGENT_SETTING_DEPRECATED_MESSAGE =
  "A plugin's `agent` setting is deprecated and will stop applying in a future release."

/** Official 2.1.323 #2211: remediation hint for plugin `agent` setting. */
export const PLUGIN_AGENT_SETTING_DEPRECATED_HINT =
  "To keep this plugin's agent as the default, set `agent` in your own settings or pass --agent."

/** Official 2.1.326 #5: remediation hint when malformed display-only manifest fields are ignored. */
export const MANIFEST_FIELD_IGNORED_HINT =
  'If you did not expect this plugin to run, disable it from /plugin, unless your organization requires it. If you maintain it, run `claude plugin validate <path>` to see the fault'

/** Official 2.1.323 #2211 (`bba`): startup notice when an enabled plugin sets `settings.agent`. */
export function formatPluginAgentStartupNotice(pluginName: string): string {
  return `Plugin "${pluginName}" set this session's agent. That will stop working in a future release: set \`agent\` in your own settings or pass --agent.`
}

/** Official 2.1.323 (#2049, #1965, #2211) + 2.1.326 (#5): user-facing message for a PluginWarning. */
export function getPluginWarningMessage(warning: PluginWarning): string {
  if (warning.warning) return warning.warning
  switch (warning.type) {
    case 'version-list-not-enabled':
      return 'Not enabled because its enabledPlugins entry is a version list. Only the value true turns on a marketplace plugin'
    case 'engine-range-invalid':
      return warning.statedText === undefined
        ? "Its Claude Code range isn't text, so it's ignored"
        : `Its Claude Code range "${warning.statedText}" isn't a version range, so it's ignored`
    case 'engine-range-exempt':
      return warning.miss
        ? `It needs Claude Code ${warning.miss.range}, this is ${warning.miss.claudeCodeVersion}. It loads anyway, because it's read from a local folder`
        : "It loads anyway, because it's read from a local folder"
    case 'plugin-agent-setting-deprecated':
      return PLUGIN_AGENT_SETTING_DEPRECATED_MESSAGE
    case 'manifest-field-ignored': {
      const fields = warning.manifestFields ?? []
      if (fields.length > 0) {
        const quoted = fields.map(f => `"${f}"`).join(' and ')
        return `${quoted} in plugin.json ${fields.length === 1 ? 'is' : 'are'} malformed and ignored. Earlier versions of Claude Code refused this plugin`
      }
      return warning.type
    }
    default:
      return warning.type
  }
}

/** Official 2.1.323 (#2049, #1965, #2211) + 2.1.326 (#5): remediation hint for a PluginWarning. */
export function getPluginWarningHint(warning: PluginWarning): string {
  switch (warning.type) {
    case 'version-list-not-enabled':
      return `Change its entry to "${warning.source ?? ''}": true in the settings file that holds the list. If that is managed settings, contact your administrator`
    case 'engine-range-invalid':
      return 'If you maintain this plugin, set engines["claude-code"] to a range such as ">=2.1.0"'
    case 'engine-range-exempt':
      return 'With this range, an installed copy would not load here'
    case 'plugin-agent-setting-deprecated':
      return PLUGIN_AGENT_SETTING_DEPRECATED_HINT
    case 'manifest-field-ignored':
      return MANIFEST_FIELD_IGNORED_HINT
    default:
      return ''
  }
}

/** Official 2.1.323 #2043 (`n0i`): redacted message for managed-settings plugin errors on persisted transports. */
export const MANAGED_PLUGIN_ERROR_REDACTED_MESSAGE =
  "A plugin enabled by managed settings did not load fully. The reason is not shown because it can include a file path, and this session's messages may be stored off this machine."

export type InitPluginErrorRow = {
  type: string
  source: string
  plugin?: string
  message: string
  path?: string
}

/**
 * Official 2.1.323 #2043 (`ZIi` / `n0i`) & #2038: select plugin load errors to
 * surface in `system/init.plugin_errors`, including errors for plugins enabled
 * by managed (`policySettings`) settings (redacting paths on persisted transports).
 */
export function selectInitPluginErrors(
  errors: readonly PluginError[],
  opts: {
    policyEnabledPluginIds?: ReadonlySet<string>
    isPersistedTransport?: boolean
  } = {},
): InitPluginErrorRow[] {
  const { policyEnabledPluginIds, isPersistedTransport = false } = opts
  const rows: InitPluginErrorRow[] = []
  for (const error of errors) {
    const isManaged =
      policyEnabledPluginIds !== undefined &&
      policyEnabledPluginIds.has(error.source)
    const isAlwaysShown =
      error.type === 'plugin-not-installed' ||
      error.type === 'engine-range-unsatisfied' ||
      error.type === 'marketplace-blocked-by-policy' ||
      error.type === 'dependency-unsatisfied' ||
      error.type === 'plugin-not-found' ||
      error.type === 'marketplace-not-found' ||
      error.type === 'marketplace-load-failed' ||
      error.type === 'manifest-parse-error' ||
      error.type === 'manifest-validation-error' ||
      error.type === 'generic-error'
    if (!isAlwaysShown && !isManaged) continue
    const path = pluginErrorInitPath(error)
    const plugin = 'plugin' in error ? error.plugin : undefined
    if (isManaged && isPersistedTransport) {
      rows.push({
        type: error.type,
        source: error.source,
        ...(plugin !== undefined ? { plugin } : {}),
        message: MANAGED_PLUGIN_ERROR_REDACTED_MESSAGE,
      })
    } else {
      rows.push({
        type: error.type,
        source: error.source,
        ...(plugin !== undefined ? { plugin } : {}),
        message: getPluginErrorMessage(error),
        ...(path !== undefined ? { path } : {}),
      })
    }
  }
  return rows
}

/**
 * Official 2.1.323 #2038 (`e0i`): format plugin load errors (`plugin-not-installed`
 * and `engine-range-unsatisfied`) for headless `-p` text-mode stderr output.
 */
export function formatHeadlessPluginErrors(
  errors: readonly { type?: string; message?: string }[] | undefined,
): string {
  if (!errors || errors.length === 0) return ''
  return errors
    .filter(
      e =>
        (e.type === 'plugin-not-installed' ||
          e.type === 'engine-range-unsatisfied') &&
        typeof e.message === 'string' &&
        e.message.length > 0,
    )
    .map(e => `${e.message}\n`)
    .join('')
}

/** densable pluginErrorInitPath — filesystem path on load errors, if any. */
export function pluginErrorInitPath(error: PluginError): string | undefined {
  if ('path' in error && typeof error.path === 'string') return error.path
  if ('manifestPath' in error && typeof error.manifestPath === 'string') {
    return error.manifestPath
  }
  return undefined
}

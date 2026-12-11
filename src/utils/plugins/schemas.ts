import { z } from 'zod/v4'
import { HooksSchema } from '../../schemas/hooks.js'
import { McpServerConfigSchema } from '../../services/mcp/types.js'
import { lazySchema } from '../lazySchema.js'
import {
  ARCHIVE_URL_POLICY_MESSAGE,
  isAllowedArchiveUrl as isAllowedArchiveUrlForSchema,
} from './pluginArchive.js'

export { ARCHIVE_URL_POLICY_MESSAGE }

/**
 * densable 2.1.238 SEA `cZt` — headersHelper / command consent UI max length.
 */
export const HEADERS_HELPER_MAX_LENGTH = 500

/**
 * densable 2.1.238 SEA `L$u` — reject non-printable ASCII or runs of 4+ spaces.
 */
const HEADERS_HELPER_PRINTABLE_ASCII = /[^\x20-\x7E]| {4,}/

/**
 * densable 2.1.238 SEA `m8s` — shared headersHelper command string schema.
 */
export const HeadersHelperCommandSchema = lazySchema(() =>
  z
    .string()
    .max(HEADERS_HELPER_MAX_LENGTH, {
      message:
        'headersHelper must not be longer than the install consent UI can display',
    })
    .refine(value => !HEADERS_HELPER_PRINTABLE_ASCII.test(value), {
      message:
        'headersHelper must be printable ASCII (letters, digits, punctuation, single spaces) with no runs of 4 or more spaces',
    }),
)

/**
 * First-layer defense against official marketplace impersonation.
 *
 * This validation blocks direct impersonation attempts like "anthropic-official",
 * "claude-marketplace", etc. Indirect variations (e.g., "my-claude-marketplace")
 * are not blocked intentionally to avoid false positives on legitimate names.
 * Source org verification provides additional protection at registration/install time.
 */

/**
 * Official marketplace names that are reserved for Anthropic/Claude official use.
 * These names are allowed ONLY for official marketplaces and blocked for third parties.
 */
export const ALLOWED_OFFICIAL_MARKETPLACE_NAMES = new Set([
  'claude-code-marketplace',
  'claude-code-plugins',
  'claude-plugins-official',
  'anthropic-marketplace',
  'anthropic-plugins',
  'agent-skills',
  'anthropic-agent-skills',
  'life-sciences',
  'knowledge-work-plugins',
  'claude-for-legal',
  'claude-for-financial-services',
  'financial-services-plugins',
  'first-party-plugins',
  'claude-tag-plugins',
])

/**
 * Official marketplaces that should NOT auto-update by default.
 * These are still reserved/allowed names, but opt out of the auto-update
 * default that other official marketplaces receive.
 */
const NO_AUTO_UPDATE_OFFICIAL_MARKETPLACES = new Set([
  'knowledge-work-plugins',
  'first-party-plugins',
])

/**
 * Check if auto-update is enabled for a marketplace.
 * Uses the stored value if set, otherwise defaults based on whether
 * it's a claudeai/pluginDirectory marketplace or an official Anthropic
 * marketplace (true) or not (false).
 * Official marketplaces in NO_AUTO_UPDATE_OFFICIAL_MARKETPLACES are excluded
 * from the auto-update default.
 *
 * Official 2.1.328 `pot(e, o, r)` (`chunk@284022131.js@49984`).
 *
 * @param marketplaceName - The name of the marketplace
 * @param entry - The marketplace entry (may have autoUpdate and/or source set)
 * @param explicitOverride - Optional explicit override taking highest priority
 * @returns Whether auto-update is enabled for this marketplace
 */
export function isMarketplaceAutoUpdate(
  marketplaceName: string,
  entry: { autoUpdate?: boolean; source?: { source?: string } },
  explicitOverride?: boolean,
): boolean {
  if (explicitOverride !== undefined) return explicitOverride
  if (entry.autoUpdate !== undefined) return entry.autoUpdate
  if (entry.source?.source === 'claudeai') return true
  if (entry.source?.source === 'pluginDirectory') return true
  const normalizedName = marketplaceName.toLowerCase()
  return (
    ALLOWED_OFFICIAL_MARKETPLACE_NAMES.has(normalizedName) &&
    !NO_AUTO_UPDATE_OFFICIAL_MARKETPLACES.has(normalizedName)
  )
}

/**
 * Pattern to detect names that impersonate official Anthropic/Claude marketplaces.
 *
 * Matches names containing variations like:
 * - "official" combined with "anthropic" or "claude" (e.g., "official-claude-plugins")
 * - "anthropic" or "claude" combined with "official" (e.g., "claude-official")
 * - Names starting with "anthropic" or "claude" followed by official-sounding terms
 *   like "marketplace", "plugins", "official", "directory", "directories"
 *   (e.g., "anthropic-marketplace-new", "claude-plugins-v2", "claude-directory")
 *
 * The pattern is case-insensitive. Official 2.1.328 `qi()` / `Li` (`chunk@284022131.js@50150`).
 */
export const BLOCKED_OFFICIAL_NAME_PATTERN =
  /(?:official[^a-z0-9]*(anthropic|claude)|(?:anthropic|claude)[^a-z0-9]*official|^(?:anthropic|claude)[^a-z0-9]*(marketplace|plugins|official|directory|directories))/i

/**
 * Pattern to detect non-ASCII characters that could be used for homograph attacks.
 * Marketplace names should only contain ASCII characters to prevent impersonation
 * via lookalike Unicode characters (e.g., Cyrillic 'а' instead of Latin 'a').
 */
const NON_ASCII_PATTERN = /[^\u0020-\u007E]/

/**
 * densable 2.1.247 — control + bidirectional-formatting code points rejected
 * in marketplace / plugin names. Official: `[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069]`.
 */
export const NAME_CONTROL_OR_BIDI_RE =
  /[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069]/u

export const MARKETPLACE_NAME_CONTROL_OR_BIDI_MESSAGE =
  'Marketplace name cannot contain control or bidirectional-formatting characters'

export const PLUGIN_NAME_CONTROL_OR_BIDI_MESSAGE =
  'Plugin name cannot contain control or bidirectional-formatting characters'

export function hasControlOrBidiFormatting(name: string): boolean {
  return NAME_CONTROL_OR_BIDI_RE.test(name)
}

/**
 * Check if a marketplace name impersonates an official Anthropic/Claude marketplace.
 *
 * @param name - The marketplace name to check
 * @returns true if the name is blocked (impersonates official), false if allowed
 */
export function isBlockedOfficialName(name: string): boolean {
  // If it's in the allowed list, it's not blocked
  if (ALLOWED_OFFICIAL_MARKETPLACE_NAMES.has(name.toLowerCase())) {
    return false
  }

  // Block names with non-ASCII characters to prevent homograph attacks
  // (e.g., using Cyrillic 'а' to impersonate 'anthropic')
  if (NON_ASCII_PATTERN.test(name)) {
    return true
  }

  // Check if it matches the blocked pattern
  return BLOCKED_OFFICIAL_NAME_PATTERN.test(name)
}

/**
 * Official `Xse` — true when a marketplace name is an ASCII look-alike of an
 * official Anthropic marketplace (not a non-ASCII homograph).
 */
export function isAsciiLookalikeOfficialName(name: string): boolean {
  return isBlockedOfficialName(name) && !NON_ASCII_PATTERN.test(name)
}

const REMOVE_CMD_MAX_NAME_LEN = 64

function formatMarketplaceRemoveStep(name: string, target = 'it'): string {
  const cmd =
    name.length <= REMOVE_CMD_MAX_NAME_LEN
      ? `claude plugin marketplace remove ${name}`
      : null
  return cmd === null
    ? `Remove ${target} in /plugin → Marketplaces`
    : `Remove ${target} with: ${cmd}`
}

const SETTINGS_LOOKALIKE_STEPS = (name: string): string[] => [
  "It was added from a settings file. To keep it, do these in order (if your organization's managed settings add it, an administrator does step 1):",
  "1. In each settings file that lists it under extraKnownMarketplaces, rename its entry (the key and its source.name) to a plain-ASCII name that doesn't look like one of Anthropic's.",
  `2. ${formatMarketplaceRemoveStep(name, 'the old name')}`,
  '(this also uninstalls its plugins and deletes their data, options and secrets).',
  "3. Start Claude Code again, in that project's folder if it is a project's settings file, then install its plugins from the renamed one.",
]

/**
 * Official `aWr` — improved remediation hint when a marketplace name looks like
 * an official Anthropic marketplace, with ordered steps when declared in a settings file.
 */
export function formatMarketplaceLookalikeHint(
  name: string,
  options: { declaredInSettings?: boolean } = {},
): string {
  if (options.declaredInSettings === true) {
    return `Reloading won't help. ${SETTINGS_LOOKALIKE_STEPS(name).join(' ')}`
  }
  return `Reloading won't help. ${formatMarketplaceRemoveStep(name)} (this also uninstalls its plugins and deletes their data, options and secrets; if its maintainer renames it, update it instead)`
}

/**
 * Official `dqs` — multi-line CLI/list error message for look-alike marketplace names.
 */
export function formatMarketplaceLookalikeCliLines(
  name: string,
  options: { declaredInSettings?: boolean } = {},
): string[] {
  const header = [
    `Claude Code refuses the marketplace name "${name}":`,
    "it looks like one of Anthropic's own. Reloading won't help.",
  ]
  if (options.declaredInSettings === true) {
    return [...header, ...SETTINGS_LOOKALIKE_STEPS(name)]
  }
  return [
    ...header,
    formatMarketplaceRemoveStep(name),
    '(this also uninstalls its plugins and deletes their data, options and secrets;',
    'if its maintainer renames it, update it instead).',
  ]
}

/**
 * Official `uqs` — refusal message when updating/reloading a look-alike marketplace.
 */
export function formatMarketplaceLookalikeUpdateRefusal(
  declaredInSettings: boolean,
): string {
  return declaredInSettings
    ? "Claude Code refuses this marketplace's name: it looks like one of Anthropic's own. Rename it in its settings file, remove the old name in /plugin → Marketplaces (plugins and data go), then restart."
    : "Claude Code refuses this marketplace's name: it looks like one of Anthropic's own. Reloading won't help. Remove it in /plugin → Marketplaces (deletes its plugins and their data, options and secrets)."
}

/**
 * The official GitHub organization for Anthropic marketplaces.
 * Reserved names must come from this org.
 */
export const OFFICIAL_GITHUB_ORG = 'anthropics'

const GITHUB_REPO_STRICT_RE = /^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9._-]+$/i
const GITHUB_OWNER_WILDCARD_RE = /^[a-z0-9](?:[a-z0-9-]{0,38})\/\*$/i

export function isValidGitHubRepoSlug(repo: string): boolean {
  if (!GITHUB_REPO_STRICT_RE.test(repo)) {
    return false
  }
  const slash = repo.indexOf('/')
  const repoName = repo.slice(slash + 1)
  if (repoName === '.' || repoName === '..' || repoName.includes('..')) {
    return false
  }
  return true
}

/**
 * Policy allowlist/blocklist matcher (strictKnownMarketplaces /
 * allowedMarketplaces / blockedMarketplaces): accepts concrete `owner/repo`
 * slugs plus the managed-settings owner-wildcard form `owner/*`.
 */
export function isValidGitHubRepoSlugOrOrgWildcard(repo: string): boolean {
  return isValidGitHubRepoSlug(repo) || GITHUB_OWNER_WILDCARD_RE.test(repo)
}

/** densable `Is` — reserved-name git URL must be github.com/anthropics/. */
export function isOfficialAnthropicsGitUrl(url: string): boolean {
  const trimmed = url.trim()
  if (!trimmed || trimmed.startsWith('-')) {
    return false
  }
  // SCP-style SSH: git@github.com:anthropics/<repo>[.git][/]
  if (/^git@github\.com:/i.test(trimmed)) {
    const rest = trimmed.slice('git@github.com:'.length)
    if (rest.includes('//') || rest.includes('\\')) {
      return false
    }
    const normalizedRest = rest.endsWith('/') ? rest.slice(0, -1) : rest
    const segments = normalizedRest.split('/')
    if (segments.length !== 2) {
      return false
    }
    const [owner, repo] = segments
    if (!owner || !repo) {
      return false
    }
    if (owner.toLowerCase() !== OFFICIAL_GITHUB_ORG) {
      return false
    }
    if (repo === '.' || repo === '..' || repo.includes('..')) {
      return false
    }
    return /^[a-z0-9._-]+(?:\.git)?$/i.test(repo)
  }
  // Standard URL: must be https://github.com/anthropics/<repo>[.git] (or ssh://git@github.com/...)
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') {
    return false
  }
  if (parsed.password !== '') {
    return false
  }
  if (parsed.protocol === 'https:' && parsed.username !== '') {
    return false
  }
  if (
    parsed.protocol === 'ssh:' &&
    parsed.username !== '' &&
    parsed.username !== 'git'
  ) {
    return false
  }
  if (parsed.hostname.toLowerCase() !== 'github.com') {
    return false
  }
  if (parsed.port !== '' || parsed.search !== '' || parsed.hash !== '') {
    return false
  }
  // Reject dot-segments and double slashes on the raw path before WHATWG URL normalization
  const schemeIdx = trimmed.indexOf('://')
  if (schemeIdx === -1) {
    return false
  }
  const afterScheme = trimmed.slice(schemeIdx + 3)
  const slashIdx = afterScheme.indexOf('/')
  if (slashIdx === -1) {
    return false
  }
  const rawPath = afterScheme.slice(slashIdx)
  if (
    rawPath.includes('\\') ||
    rawPath.includes('//') ||
    rawPath.split('/').some(seg => seg === '..' || seg === '.')
  ) {
    return false
  }
  const segments = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/')
  if (segments.length !== 2) {
    return false
  }
  const [owner, repo] = segments
  if (!owner || !repo) {
    return false
  }
  if (owner.toLowerCase() !== OFFICIAL_GITHUB_ORG) {
    return false
  }
  if (repo === '.' || repo === '..' || repo.includes('..')) {
    return false
  }
  return /^[a-z0-9._-]+(?:\.git)?$/i.test(repo)
}

/**
 * Validate that a marketplace with a reserved name comes from the official source.
 *
 * Reserved names (in ALLOWED_OFFICIAL_MARKETPLACE_NAMES) can only be used by
 * marketplaces from the official Anthropic GitHub organization.
 *
 * @param name - The marketplace name
 * @param source - The marketplace source configuration
 * @returns An error message if validation fails, or null if valid
 */
export function validateOfficialNameSource(
  name: string,
  source: { source: string; repo?: string; url?: string; ref?: string },
): string | null {
  const normalizedName = name.toLowerCase()

  // Only validate reserved names
  if (!ALLOWED_OFFICIAL_MARKETPLACE_NAMES.has(normalizedName)) {
    return null // Not a reserved name, no source validation needed
  }

  // Official 2.1.325 #2378 (`I8e`): reserved official marketplaces must follow
  // a branch or tag, not a pinned full commit SHA.
  if (
    typeof source.ref === 'string' &&
    /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(source.ref)
  ) {
    return `The name '${name}' is reserved for official Anthropic marketplaces, which follow a branch or tag. Remove \`ref\`, or use a branch or tag.`
  }

  // Check for GitHub source type
  if (source.source === 'github') {
    // Strictly validate two-segment GitHub owner/repo slug (rejects `%`, `\`,
    // `..`, `#`, `?`, whitespace, extra slashes, etc.) and verify official org.
    const repo = source.repo || ''
    if (
      !isValidGitHubRepoSlug(repo) ||
      !repo.toLowerCase().startsWith(`${OFFICIAL_GITHUB_ORG}/`)
    ) {
      return `The name '${name}' is reserved for official Anthropic marketplaces. Only repositories from 'github.com/${OFFICIAL_GITHUB_ORG}/' can use this name.`
    }
    return null // Valid: reserved name from official GitHub source
  }

  // Check for git URL source type. densable Is(url).
  if (source.source === 'git' && source.url) {
    if (isOfficialAnthropicsGitUrl(source.url)) {
      return null // Valid: reserved name from official git URL
    }

    return `The name '${name}' is reserved for official Anthropic marketplaces. Only repositories from 'github.com/${OFFICIAL_GITHUB_ORG}/' can use this name.`
  }

  // Reserved names must come from GitHub (either 'github' or 'git' source)
  return `The name '${name}' is reserved for official Anthropic marketplaces and can only be used with GitHub sources from the '${OFFICIAL_GITHUB_ORG}' organization.`
}

/**
 * Schema for relative file paths that must start with './'
 */
const RelativePath = lazySchema(() => z.string().startsWith('./'))

/**
 * densable 2.1.221: plugins may set `skills: "."` to treat the plugin root as
 * a skill directory (SKILL.md at plugin root). Other relative paths still use
 * RelativePath (`./…`).
 */
const PluginSkillPath = lazySchema(() =>
  z.union([
    z.literal('.').describe('Plugin root (SKILL.md at plugin root)'),
    RelativePath().describe(
      'Path to additional skill directory relative to the plugin root',
    ),
  ]),
)

/**
 * Schema for relative paths to JSON files
 */
const RelativeJSONPath = lazySchema(() => RelativePath().endsWith('.json'))

/**
 * Schema for MCPB (MCP Bundle) file paths
 * Supports both local relative paths and remote URLs
 */
const McpbPath = lazySchema(() =>
  z.union([
    RelativePath()
      .refine(path => path.endsWith('.mcpb') || path.endsWith('.dxt'), {
        message: 'MCPB file path must end with .mcpb or .dxt',
      })
      .describe('Path to MCPB file relative to plugin root'),
    z
      .string()
      .url()
      .refine(url => url.endsWith('.mcpb') || url.endsWith('.dxt'), {
        message: 'MCPB URL must end with .mcpb or .dxt',
      })
      .describe('URL to MCPB file'),
  ]),
)

/**
 * Schema for relative paths to Markdown files
 */
const RelativeMarkdownPath = lazySchema(() => RelativePath().endsWith('.md'))

/**
 * Schema for relative paths to command sources (markdown files or directories containing SKILL.md)
 */
const RelativeCommandPath = lazySchema(() =>
  z.union([
    RelativeMarkdownPath(),
    RelativePath(), // Allow any relative path, including directories
  ]),
)

/**
 * Shared marketplace-name validation. Used by both PluginMarketplaceSchema
 * (validates fetched marketplace.json) and the settings arm of
 * MarketplaceSourceSchema (validates inline names in settings.json).
 *
 * The two must stay in sync: loadAndCacheMarketplace's case 'settings' writes
 * to join(cacheDir, source.name) BEFORE the post-write PluginMarketplaceSchema
 * validation runs. Any name that passes the settings arm but fails
 * PluginMarketplaceSchema leaves orphaned files in the cache (cleanupNeeded=false).
 * A single shared schema makes drift impossible.
 */
const MarketplaceNameSchema = lazySchema(() =>
  z
    .string()
    .min(1, 'Marketplace must have a name')
    .refine(name => !name.includes(' '), {
      message:
        'Marketplace name cannot contain spaces. Use kebab-case (e.g., "my-marketplace")',
    })
    .refine(name => !hasControlOrBidiFormatting(name), {
      message: MARKETPLACE_NAME_CONTROL_OR_BIDI_MESSAGE,
    })
    .refine(
      name =>
        !name.includes('/') &&
        !name.includes('\\') &&
        !name.includes('..') &&
        name !== '.',
      {
        message:
          'Marketplace name cannot contain path separators (/ or \\), ".." sequences, or be "."',
      },
    )
    .refine(name => !isBlockedOfficialName(name), {
      message:
        'Marketplace name impersonates an official Anthropic/Claude marketplace',
    })
    .refine(name => name.toLowerCase() !== 'inline', {
      message:
        'Marketplace name "inline" is reserved for --plugin-dir session plugins',
    })
    .refine(name => name.toLowerCase() !== 'builtin', {
      message: 'Marketplace name "builtin" is reserved for built-in plugins',
    })
    // densable D9u.synced — official reserved marketplace name
    .refine(name => name.toLowerCase() !== 'synced', {
      message:
        'Marketplace name "synced" is reserved for plugins synced from your claude.ai account',
    }),
)

/**
 * Schema for plugin author information
 */
export const PluginAuthorSchema = lazySchema(() =>
  z.object({
    name: z
      .string()
      .min(1, 'Author name cannot be empty')
      .describe('Display name of the plugin author or organization'),
    email: z
      .string()
      .optional()
      .describe('Contact email for support or feedback'),
    url: z
      .string()
      .optional()
      .describe('Website, GitHub profile, or organization URL'),
  }),
)

const MAX_PLUGIN_NETWORK_HOSTS = 256

const PluginManifestNetworkSchema = lazySchema(() =>
  z
    .preprocess(
      value =>
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Array.isArray((value as { hosts?: unknown }).hosts)
          ? {
              hosts: (value as { hosts: unknown[] }).hosts
                .slice(0, MAX_PLUGIN_NETWORK_HOSTS)
                .map(h => (typeof h === 'string' ? h : '')),
            }
          : undefined,
      z
        .object({
          hosts: z
            .array(z.string())
            .describe(
              'Hosts in sandbox.network.allowedDomains syntax: a host, with an optional leading "*." and an optional ":port".',
            ),
        })
        .optional(),
    )
    .optional(),
)

/**
 * Metadata part of the plugin manifest file (plugin.json)
 *
 * This schema validates the structure of plugin manifests and provides
 * runtime type checking when loading plugins from disk.
 */
const PluginManifestMetadataSchema = lazySchema(() =>
  z.object({
    $schema: z
      .string()
      .optional()
      .describe(
        'JSON Schema reference for editor autocomplete/validation; ignored at load time',
      ),
    name: z
      .string()
      .min(1, 'Plugin name cannot be empty')
      .refine(name => !name.includes(' '), {
        message:
          'Plugin name cannot contain spaces. Use kebab-case (e.g., "my-plugin")',
      })
      .refine(name => !hasControlOrBidiFormatting(name), {
        message: PLUGIN_NAME_CONTROL_OR_BIDI_MESSAGE,
      })
      .describe(
        'Unique identifier for the plugin, used for namespacing (prefer kebab-case)',
      ),
    displayName: z
      .string()
      .optional()
      .describe(
        'Human-readable name shown in UI (e.g., "GitHub Utils"). Falls back to `name` when omitted. Unlike `name`, may contain spaces and any casing; not used for namespacing or lookup.',
      ),
    version: z
      .string()
      .optional()
      .describe(
        'Semantic version (e.g., 1.2.3) following semver.org specification',
      ),
    description: z
      .string()
      .optional()
      .describe('Brief, user-facing explanation of what the plugin provides'),
    defaultEnabled: z
      .boolean()
      .optional()
      .describe('Whether a built-in plugin is enabled by default'),
    author: PluginAuthorSchema()
      .optional()
      .describe('Information about the plugin creator or maintainer'),
    homepage: z
      .string()
      .url()
      .optional()
      .describe('Plugin homepage or documentation URL'),
    repository: z.string().optional().describe('Source code repository URL'),
    license: z
      .string()
      .optional()
      .describe('SPDX license identifier (e.g., MIT, Apache-2.0)'),
    keywords: z
      .array(z.string())
      .optional()
      .describe('Tags for plugin discovery and categorization'),
    dependencies: z
      .array(DependencyRefSchema())
      .optional()
      .describe(
        'Plugins that must be enabled for this plugin to function. Bare names (no "@marketplace") are resolved against the declaring plugin\'s own marketplace.',
      ),
    optionalDependencies: z
      .array(DependencyRefSchema())
      .optional()
      .describe(
        'Plugins that enhance this plugin when available. All available optional dependencies are installed without blocking if one cannot be resolved.',
      ),
    metadata: z
      .preprocess(
        value =>
          value !== null && typeof value === 'object' && !Array.isArray(value)
            ? value
            : undefined,
        z.record(z.string(), z.unknown()).optional(),
      )
      .describe(
        "Free-form metadata for the plugin author's own use (e.g. entitlement or catalog fields). Preserved on the parsed manifest but not read by Claude Code.",
      ),
    engines: z
      .preprocess(
        value =>
          value !== null && typeof value === 'object' && !Array.isArray(value)
            ? value
            : undefined,
        z.record(z.string(), z.unknown()).optional(),
      )
      .optional()
      .describe(
        'Compatible runtime versions, e.g. { "claude-code": ">=2.1.0" }',
      ),
    network: PluginManifestNetworkSchema().describe(
      'The network hosts any part of the plugin reaches, as its author states them, for `claude plugin validate` to list.',
    ),
  }),
)

const HOOKS_JSON_KNOWN_KEYS = new Set([
  '$schema',
  'description',
  'hooks',
  'modules',
  'surface',
])

const HOOKS_MODULE_CODE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.jsx',
  '.js',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
] as const

const HOOKS_MODULE_CODE_EXTENSIONS_LIST = `${HOOKS_MODULE_CODE_EXTENSIONS.slice(0, -1).join(', ')} or ${HOOKS_MODULE_CODE_EXTENSIONS.at(-1)}`

function formatHooksJsonKey(key: string): string {
  return `"${key.length <= 40 ? key : `${key.slice(0, 40)}...`}"`
}

/**
 * densable `t6e` — unknown keys on hooks.json (not a parse failure).
 * Allowlist: $schema, description, hooks, modules, surface.
 */
export function collectUnknownPluginHooksJsonKeyWarnings(
  raw: unknown,
): string[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return []
  }
  const record = raw as Record<string, unknown>
  const unknownKeys: string[] = []
  for (const key of Object.keys(record)) {
    if (!HOOKS_JSON_KNOWN_KEYS.has(key)) {
      unknownKeys.push(formatHooksJsonKey(key))
    }
  }
  const hooks = record.hooks
  if (hooks !== null && typeof hooks === 'object' && !Array.isArray(hooks)) {
    for (const [event, matchers] of Object.entries(
      hooks as Record<string, unknown>,
    )) {
      const list = Array.isArray(matchers) ? matchers : []
      list.forEach((matcher, index) => {
        if (matcher === null || typeof matcher !== 'object') {
          return
        }
        const loc = `hooks.${event.length <= 40 ? event : `${event.slice(0, 40)}...`}[${index}]`
        for (const key of Object.keys(matcher as Record<string, unknown>)) {
          if (key !== 'matcher' && key !== 'hooks') {
            unknownKeys.push(`${formatHooksJsonKey(key)} in ${loc}`)
          }
        }
      })
    }
  }
  if (unknownKeys.length === 0) {
    return []
  }
  const shown = unknownKeys.slice(0, 5)
  const extra = unknownKeys.length - shown.length
  const noun = unknownKeys.length === 1 ? 'key' : 'keys'
  return [
    `hooks.json: unknown ${noun} ${shown.join(', ')}${
      extra > 0 ? ` and ${extra} more` : ''
    } ignored`,
  ]
}

/**
 * Schema for plugin hooks configuration (hooks.json)
 *
 * densable 2.1.283 `Xmn`: `$schema` (ignored at load), description, hooks,
 * modules (max 1), surface (gone). Refine requires hooks and/or modules.
 */
export const PluginHooksSchema = lazySchema(() =>
  z
    .object({
      $schema: z
        .string()
        .optional()
        .catch(undefined)
        .describe(
          'JSON Schema reference for editor autocomplete/validation; ignored at load time',
        ),
      description: z
        .string()
        .optional()
        .describe('Brief, user-facing explanation of what these hooks provide'),
      hooks: z
        .lazy(() => HooksSchema())
        .optional()
        .describe(
          'The hooks provided by the plugin, in the same format as the one used for settings',
        ),
      modules: z
        .array(z.string())
        .max(1, {
          message:
            'hooks.json `modules` names one hooks module per plugin; a second entry is refused',
        })
        .optional()
        .describe(
          `The hooks module: one path, relative to this hooks.json, of a module exporting register(on). The module, and every file it imports from the plugin, is named like code (${HOOKS_MODULE_CODE_EXTENSIONS_LIST}; a file named otherwise is not loaded) and is an ES module whatever its suffix. What it hooks and calls is read from its source before it loads; \`claude plugin validate\` shows the result.`,
        ),
      surface: z
        .never({
          error:
            'hooks.json `surface` is gone: name the module in the Client element, `Client({ module: "./board.tsx", key })`, a path relative to the file that builds it',
        })
        .optional(),
    })
    .refine(
      value => value.hooks !== undefined || (value.modules?.length ?? 0) > 0,
      {
        message:
          'hooks.json must have `hooks` (the hook matchers) or `modules` (hooks modules), or both',
      },
    ),
)

/**
 * Schema for additional hooks configuration in plugin manifest
 *
 * Allows plugins to specify hooks either inline or via external files,
 * supplementing any hooks defined in the standard hooks/hooks.json location.
 */
const PluginManifestHooksSchema = lazySchema(() =>
  z.object({
    hooks: z.union([
      RelativeJSONPath().describe(
        'Path to file with additional hooks (in addition to those in hooks/hooks.json, if it exists), relative to the plugin root',
      ),
      z
        .lazy(() => HooksSchema())
        .describe(
          'Additional hooks (in addition to those in hooks/hooks.json, if it exists)',
        ),
      z.array(
        z.union([
          RelativeJSONPath().describe(
            'Path to file with additional hooks (in addition to those in hooks/hooks.json, if it exists), relative to the plugin root',
          ),
          z
            .lazy(() => HooksSchema())
            .describe(
              'Additional hooks (in addition to those in hooks/hooks.json, if it exists)',
            ),
        ]),
      ),
    ]),
  }),
)

/**
 * Schema for command metadata when using object-mapping format
 *
 * Allows marketplace entries to provide rich metadata for commands including
 * custom descriptions and frontmatter overrides.
 *
 * Commands can be defined with either:
 * - source: Path to a markdown file
 * - content: Inline markdown content
 */
export const CommandMetadataSchema = lazySchema(() =>
  z
    .object({
      source: RelativeCommandPath()
        .optional()
        .describe('Path to command markdown file, relative to plugin root'),
      content: z
        .string()
        .optional()
        .describe('Inline markdown content for the command'),
      description: z
        .string()
        .optional()
        .describe('Command description override'),
      argumentHint: z
        .string()
        .optional()
        .describe('Hint for command arguments (e.g., "[file]")'),
      model: z.string().optional().describe('Default model for this command'),
      allowedTools: z
        .array(z.string())
        .optional()
        .describe('Tools allowed when command runs'),
    })
    .refine(
      data => (data.source && !data.content) || (!data.source && data.content),
      {
        message:
          'Command must have either "source" (file path) or "content" (inline markdown), but not both',
      },
    ),
)

/**
 * Schema for additional command definitions in plugin manifest
 *
 * Allows plugins to specify extra command files or skill directories beyond those
 * in the standard commands/ directory.
 *
 * Supports three formats:
 * 1. Single path: "./README.md"
 * 2. Array of paths: ["./README.md", "./docs/guide.md"]
 * 3. Object mapping: { "about": { "source": "./README.md", "description": "..." } }
 */
const PluginManifestCommandsSchema = lazySchema(() =>
  z.object({
    commands: z.union([
      // TODO (future work): allow globs?
      RelativeCommandPath().describe(
        'Path to additional command file or skill directory (in addition to those in the commands/ directory, if it exists), relative to the plugin root',
      ),
      z
        .array(
          RelativeCommandPath().describe(
            'Path to additional command file or skill directory (in addition to those in the commands/ directory, if it exists), relative to the plugin root',
          ),
        )
        .describe(
          'List of paths to additional command files or skill directories',
        ),
      z
        .record(z.string(), CommandMetadataSchema())
        .describe(
          'Object mapping of command names to their metadata and source files. Command name becomes the slash command name (e.g., "about" → "/plugin:about")',
        ),
    ]),
  }),
)

/**
 * Schema for additional agent definitions in plugin manifest
 *
 * Allows plugins to specify extra agent files beyond those in the
 * standard agents/ directory.
 */
const PluginManifestAgentsSchema = lazySchema(() =>
  z.object({
    agents: z.union([
      // TODO (future work): allow globs?
      RelativeMarkdownPath().describe(
        'Path to additional agent file (in addition to those in the agents/ directory, if it exists), relative to the plugin root',
      ),
      z
        .array(
          RelativeMarkdownPath().describe(
            'Path to additional agent file (in addition to those in the agents/ directory, if it exists), relative to the plugin root',
          ),
        )
        .describe('List of paths to additional agent files'),
    ]),
  }),
)

/**
 * Schema for additional skill definitions in plugin manifest
 *
 * Allows plugins to specify extra skill directories beyond those in the
 * standard skills/ directory.
 */
const PluginManifestSkillsSchema = lazySchema(() =>
  z.object({
    skills: z.union([
      PluginSkillPath().describe(
        'Path to additional skill directory (in addition to those in the skills/ directory, if it exists), relative to the plugin root. Use "." for the plugin root.',
      ),
      z
        .array(
          PluginSkillPath().describe(
            'Path to additional skill directory (in addition to those in the skills/ directory, if it exists), relative to the plugin root. Use "." for the plugin root.',
          ),
        )
        .describe('List of paths to additional skill directories'),
    ]),
  }),
)

/**
 * Schema for additional output style definitions in plugin manifest
 *
 * Allows plugins to specify extra output style files or directories beyond those in the
 * standard output-styles/ directory.
 */
const PluginManifestOutputStylesSchema = lazySchema(() =>
  z.object({
    outputStyles: z.union([
      RelativePath().describe(
        'Path to additional output styles directory or file (in addition to those in the output-styles/ directory, if it exists), relative to the plugin root',
      ),
      z
        .array(
          RelativePath().describe(
            'Path to additional output styles directory or file (in addition to those in the output-styles/ directory, if it exists), relative to the plugin root',
          ),
        )
        .describe(
          'List of paths to additional output styles directories or files',
        ),
    ]),
  }),
)

// Helper validators for LSP config
const nonEmptyString = lazySchema(() => z.string().min(1))
const fileExtension = lazySchema(() =>
  z
    .string()
    .min(2)
    .refine(ext => ext.startsWith('.'), {
      message: 'File extensions must start with dot (e.g., ".ts", not "ts")',
    }),
)

/**
 * Schema for MCP server configurations in plugin manifest
 *
 * Allows plugins to provide MCP servers either inline or via external
 * configuration files, supplementing any servers in .mcp.json.
 */
const PluginManifestMcpServerSchema = lazySchema(() =>
  z.object({
    mcpServers: z.union([
      RelativeJSONPath().describe(
        'MCP servers to include in the plugin (in addition to those in the .mcp.json file, if it exists)',
      ),
      McpbPath().describe(
        'Path or URL to MCPB file containing MCP server configuration',
      ),
      z
        .record(z.string(), McpServerConfigSchema())
        .describe('MCP server configurations keyed by server name'),
      z
        .array(
          z.union([
            RelativeJSONPath().describe(
              'Path to MCP servers configuration file',
            ),
            McpbPath().describe('Path or URL to MCPB file'),
            z
              .record(z.string(), McpServerConfigSchema())
              .describe('Inline MCP server configurations'),
          ]),
        )
        .describe(
          'Array of MCP server configurations (paths, MCPB files, or inline definitions)',
        ),
    ]),
  }),
)

/**
 * Schema for a single user-configurable option in plugin manifest userConfig.
 *
 * Shape intentionally matches `McpbUserConfigurationOption` from
 * `@anthropic-ai/mcpb` so the parsed result is structurally assignable to
 * `UserConfigSchema` in mcpbHandler.ts — this lets us reuse
 * `validateUserConfig` and the config dialog without modification.
 * `title` and `description` are required (not optional) because the upstream
 * type requires them and the config dialog renders them.
 *
 * Used by both the top-level manifest.userConfig and the per-channel
 * channels[].userConfig (assistant-mode channels).
 */
const PluginUserConfigOptionSchema = lazySchema(() =>
  z
    .object({
      type: z
        .enum(['string', 'number', 'boolean', 'directory', 'file'])
        .describe('Type of the configuration value'),
      options: z
        .array(z.string())
        .optional()
        .describe(
          'Allowed values for a string option (densable agents-md modes)',
        ),
      title: z
        .string()
        .describe('Human-readable label shown in the config dialog'),
      description: z
        .string()
        .describe('Help text shown beneath the field in the config dialog'),
      required: z
        .boolean()
        .optional()
        .describe('If true, validation fails when this field is empty'),
      default: z
        .union([z.string(), z.number(), z.boolean(), z.array(z.string())])
        .optional()
        .describe('Default value used when the user provides nothing'),
      multiple: z
        .boolean()
        .optional()
        .describe('For string type: allow an array of strings'),
      sensitive: z
        .boolean()
        .optional()
        .describe(
          'If true, masks dialog input and stores value in secure storage (keychain/credentials file) instead of settings.json',
        ),
      min: z.number().optional().describe('Minimum value (number type only)'),
      max: z.number().optional().describe('Maximum value (number type only)'),
    })
    .strict(),
)

/**
 * Schema for the top-level userConfig field in plugin manifest.
 *
 * Declares user-configurable values the plugin needs. Users are prompted at
 * enable time. Non-sensitive values go to settings.json
 * pluginConfigs[pluginId].options; sensitive values go to secure storage.
 * Values are available as ${user_config.KEY} in MCP/LSP server config, hook
 * commands, and (non-sensitive only) skill/agent content.
 */
const PluginManifestUserConfigSchema = lazySchema(() =>
  z.object({
    userConfig: z
      .record(
        z
          .string()
          .regex(
            /^[A-Za-z_]\w*$/,
            'Option keys must be valid identifiers (letters, digits, underscore; no leading digit) — they become CLAUDE_PLUGIN_OPTION_<KEY> env vars in hooks',
          ),
        PluginUserConfigOptionSchema(),
      )
      .optional()
      .describe(
        'User-configurable values this plugin needs. Prompted at enable time. ' +
          'Non-sensitive values saved to settings.json; sensitive values to secure storage ' +
          '(macOS keychain or .credentials.json). Available as ${user_config.KEY} in ' +
          'MCP/LSP server config, hook commands, and (non-sensitive only) skill/agent content. ' +
          'Note: sensitive values share a single keychain entry with OAuth tokens — keep ' +
          'secret counts small to stay under the ~2KB stdin-safe limit (see INC-3028).',
      ),
  }),
)

/**
 * Schema for channel declarations in plugin manifest.
 *
 * A channel is an MCP server that emits `notifications/claude/channel` to
 * inject messages into the conversation (Telegram, Slack, Discord, etc.).
 * Declaring it here lets the plugin prompt for user config (bot tokens,
 * owner IDs) at install time via the PluginOptionsFlow prompt,
 * rather than requiring users to hand-edit settings.json.
 *
 * The `server` field must match a key in the plugin's `mcpServers` — this is
 * not cross-validated at schema parse time (the mcpServers field can be a
 * path to a JSON file we haven't read yet), so the check happens at load
 * time in mcpPluginIntegration.ts instead.
 */
const PluginManifestChannelsSchema = lazySchema(() =>
  z.object({
    channels: z
      .array(
        z
          .object({
            server: z
              .string()
              .min(1)
              .describe(
                "Name of the MCP server this channel binds to. Must match a key in this plugin's mcpServers.",
              ),
            displayName: z
              .string()
              .optional()
              .describe(
                'Human-readable name shown in the config dialog title (e.g., "Telegram"). Defaults to the server name.',
              ),
            userConfig: z
              .record(z.string(), PluginUserConfigOptionSchema())
              .optional()
              .describe(
                'Fields to prompt the user for when enabling this plugin in assistant mode. ' +
                  'Saved values are substituted into ${user_config.KEY} references in the mcpServers env.',
              ),
          })
          .strict(),
      )
      .describe(
        'Channels this plugin provides. Each entry declares an MCP server as a message channel ' +
          'and optionally specifies user configuration to prompt for at enable time.',
      ),
  }),
)

/**
 * Schema for individual LSP server configuration.
 */
export const LspServerConfigSchema = lazySchema(() =>
  z.strictObject({
    command: z
      .string()
      .min(1)
      .refine(
        cmd => {
          // Commands with spaces should use args array instead
          if (cmd.includes(' ') && !cmd.startsWith('/')) {
            return false
          }
          return true
        },
        {
          message:
            'Command should not contain spaces. Use args array for arguments.',
        },
      )
      .describe(
        'Command to execute the LSP server (e.g., "typescript-language-server")',
      ),
    args: z
      .array(nonEmptyString())
      .optional()
      .describe('Command-line arguments to pass to the server'),
    extensionToLanguage: z
      .record(fileExtension(), nonEmptyString())
      .refine(record => Object.keys(record).length > 0, {
        message: 'extensionToLanguage must have at least one mapping',
      })
      .describe(
        'Mapping from file extension to LSP language ID. File extensions and languages are derived from this mapping.',
      ),
    transport: z
      .enum(['stdio', 'socket'])
      .default('stdio')
      .describe('Communication transport mechanism'),
    env: z
      .record(z.string(), z.string())
      .optional()
      .describe('Environment variables to set when starting the server'),
    initializationOptions: z
      .unknown()
      .optional()
      .describe(
        'Initialization options passed to the server during initialization',
      ),
    settings: z
      .unknown()
      .optional()
      .describe(
        'Settings passed to the server via workspace/didChangeConfiguration',
      ),
    workspaceFolder: z
      .string()
      .optional()
      .describe('Workspace folder path to use for the server'),
    startupTimeout: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Maximum time to wait for server startup (milliseconds)'),
    requestTimeout: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Maximum time to wait for an LSP request or silent startup wait (milliseconds)',
      ),
    shutdownTimeout: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Maximum time to wait for graceful shutdown (milliseconds)'),
    restartOnCrash: z
      .boolean()
      .optional()
      .describe('Whether to restart the server if it crashes'),
    maxRestarts: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Maximum number of restart attempts before giving up'),
  }),
)

/**
 * Schema for LSP server declarations in plugin manifest.
 * Supports multiple formats:
 * - String: path to .lsp.json file
 * - Object: inline server configs { "serverName": {...} }
 * - Array: mix of strings and objects
 */
const PluginManifestLspServerSchema = lazySchema(() =>
  z.object({
    lspServers: z.union([
      RelativeJSONPath().describe(
        'Path to .lsp.json configuration file relative to plugin root',
      ),
      z
        .record(z.string(), LspServerConfigSchema())
        .describe('LSP server configurations keyed by server name'),
      z
        .array(
          z.union([
            RelativeJSONPath().describe('Path to LSP configuration file'),
            z
              .record(z.string(), LspServerConfigSchema())
              .describe('Inline LSP server configurations'),
          ]),
        )
        .describe(
          'Array of LSP server configurations (paths or inline definitions)',
        ),
    ]),
  }),
)

/**
 * Schema for npm package names
 *
 * Validates npm package names including scoped packages.
 * Prevents path traversal attacks by disallowing '..' and '//'.
 *
 * Valid examples:
 * - "express"
 * - "@babel/core"
 * - "lodash.debounce"
 *
 * Invalid examples:
 * - "../../../etc/passwd"
 * - "package//name"
 */
const NpmPackageNameSchema = lazySchema(() =>
  z
    .string()
    .refine(
      name => !name.includes('..') && !name.includes('//'),
      'Package name cannot contain path traversal patterns',
    )
    .refine(name => {
      // Allow scoped packages (@org/package) and regular packages
      const scopedPackageRegex = /^@[a-z0-9][a-z0-9-._]*\/[a-z0-9][a-z0-9-._]*$/
      const regularPackageRegex = /^[a-z0-9][a-z0-9-._]*$/
      return scopedPackageRegex.test(name) || regularPackageRegex.test(name)
    }, 'Invalid npm package name format'),
)

/**
 * Schema for plugin settings that get merged into the settings cascade.
 * Accepts any record here; filtering to allowlisted keys happens at load time
 * in pluginLoader.ts via PluginSettingsSchema (derived from SettingsSchema).
 */
const PluginManifestSettingsSchema = lazySchema(() =>
  z.object({
    settings: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        'Settings to merge when plugin is enabled. ' +
          'Only allowlisted keys are kept (currently: agent)',
      ),
  }),
)

/**
 * Official Gg / Moi / pr (#1197) — background watch scripts in
 * `monitors/monitors.json` or `manifest.monitors` / `manifest.experimental.monitors`.
 */
export const PluginMonitorSchema = lazySchema(() =>
  z.strictObject({
    name: z
      .string()
      .min(1)
      .describe(
        'Identifier for this monitor, unique within the plugin. Used to dedupe so re-arming (plugin reload, repeat skill invoke) does not spawn duplicates.',
      ),
    command: z
      .string()
      .min(1)
      .describe(
        'Shell command to run as a persistent background monitor. Each stdout line is delivered to the model as a <task_notification> event; the process runs for the session lifetime.',
      ),
    description: z
      .string()
      .min(1)
      .describe(
        'Short human-readable description of what is being monitored (shown in task panel and notification summary).',
      ),
    when: z
      .union([
        z.literal('always'),
        z
          .string()
          .startsWith('on-skill-invoke:')
          .refine(s => s.length > 16, {
            message: 'on-skill-invoke: must specify a skill name',
          }),
      ])
      .default('always')
      .describe(
        'Arm trigger. "always" arms at session start and on plugin reload. "on-skill-invoke:<skill>" arms the first time that skill is dispatched (via Skill tool or slash command).',
      ),
  }),
)

export type PluginMonitorConfig = z.infer<
  ReturnType<typeof PluginMonitorSchema>
>

export const PluginMonitorsArraySchema = lazySchema(() =>
  z
    .array(PluginMonitorSchema())
    .refine(items => new Set(items.map(i => i.name)).size === items.length, {
      message: 'Monitor names must be unique within a plugin',
    }),
)

export const PluginManifestMonitorsSchema = lazySchema(() =>
  z.object({
    monitors: z
      .union([
        z
          .string()
          .describe(
            'Path to a JSON file containing the monitors array, relative to the plugin root',
          ),
        PluginMonitorsArraySchema(),
      ])
      .describe(
        'Background watch scripts the host arms as persistent Monitor tasks (unsandboxed, same trust tier as hooks) so plugins need not instruct the model to arm them. When omitted, monitors/monitors.json at the plugin root is loaded if present.',
      ),
  }),
)

/**
 * Official 2.1.328 `fr()` (`chunk@284022131.js@62500`) — plugin themes paths.
 */
const PluginManifestThemesSchema = lazySchema(() =>
  z.object({
    themes: z.union([
      RelativePath().describe(
        'Path to a themes directory or file, relative to the plugin root. When set, the themes/ directory is not auto-loaded — list its files here if you want both.',
      ),
      z
        .array(
          RelativePath().describe(
            'Path to a themes directory or file, relative to the plugin root. When set, the themes/ directory is not auto-loaded — list its files here if you want both.',
          ),
        )
        .describe(
          'List of theme directory or file paths. When set, the themes/ directory is not auto-loaded.',
        ),
    ]),
  }),
)

/**
 * Official 2.1.328 `la()` (`chunk@284022131.js@62900`) — plugin workflows paths.
 */
const PluginManifestWorkflowsSchema = lazySchema(() =>
  z.object({
    workflows: z
      .union([
        RelativePath().describe(
          'Path to a workflows directory or .js file, relative to the plugin root. When set, the workflows/ directory is not auto-loaded — list its files here if you want both.',
        ),
        z
          .array(
            RelativePath().describe(
              'Path to a workflows directory or .js file, relative to the plugin root. When set, the workflows/ directory is not auto-loaded — list its files here if you want both.',
            ),
          )
          .describe(
            'List of workflow directory or .js file paths. When set, the workflows/ directory is not auto-loaded.',
          ),
      ])
      .optional(),
  }),
)

/**
 * Official 2.1.328 `ba()` (`chunk@284022131.js@72400`) — plugin type contract (.d.ts).
 */
const PluginManifestTypesSchema = lazySchema(() =>
  z.object({
    types: RelativePath()
      .refine(p => p.endsWith('.d.ts'), {
        message:
          "types must name a TypeScript declaration file ending in '.d.ts'",
      })
      .refine(p => !p.split(/[\\/]/).includes('..'), {
        message:
          "types must stay inside the plugin directory (no '..' segment)",
      })
      .optional()
      .describe(
        "Path to the plugin's type contract, relative to the plugin root and starting with ./ (a self-contained .d.ts file).",
      ),
  }),
)

const PLUGIN_BINARY_NAME_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9_-])?$/
const PLUGIN_BINARY_SHA256_RE = /^[0-9a-f]{64}$/
const MAX_PLUGIN_BINARIES = 64

const PluginBinaryEntrySchema = lazySchema(() =>
  z.object({
    sha256: z.string().regex(PLUGIN_BINARY_SHA256_RE),
  }),
)

function parsePluginBinariesMap(
  raw: unknown,
): Record<string, { sha256: string }> | undefined {
  const parsed = z.record(z.string(), z.unknown()).safeParse(raw)
  if (!parsed.success) return undefined
  const out: Record<string, { sha256: string }> = Object.create(null)
  let count = 0
  for (const [key, val] of Object.entries(parsed.data)) {
    if (count >= MAX_PLUGIN_BINARIES) break
    const entry = PluginBinaryEntrySchema().safeParse(val)
    if (PLUGIN_BINARY_NAME_RE.test(key) && entry.success) {
      out[key] = entry.data
      count++
    }
  }
  return count > 0 ? out : undefined
}

/**
 * Official 2.1.328 `ha()` (`chunk@284022131.js@72100`) — sha256-pinned binaries.
 */
const PluginManifestBinariesSchema = lazySchema(() =>
  z.object({
    binaries: z
      .unknown()
      .transform(parsePluginBinariesMap)
      .describe(
        'sha256-pinned files to fetch into bin/ at install time, keyed by basename (target triple encoded in the name)',
      ),
  }),
)

const PluginSyntaxHighlightingLanguageSchema = lazySchema(() =>
  z
    .object({
      id: z
        .string()
        .max(64)
        .regex(/^[a-z][a-z0-9_-]*$/, 'must match ^[a-z][a-z0-9_-]*$'),
      remote: z
        .string()
        .max(256)
        .regex(
          /^(npm:[@a-z0-9/._-]+(@[a-z0-9._+-]+)?|github:[\w.-]+\/[\w.-]+@[\w./-]+#.+\.js)$/,
          'must be npm:<pkg>[@ver] or github:<owner>/<repo>@<ref>#<path>.js',
        )
        .optional(),
      integrity: z
        .string()
        .max(512)
        .regex(
          /^sha(256|384|512)-[A-Za-z0-9+/=]+$/,
          'must be SRI form: sha256-, sha384-, or sha512-<base64>',
        )
        .optional(),
    })
    .strict(),
)

const PluginSyntaxHighlightingSchema = lazySchema(() =>
  z.object({
    syntaxHighlighting: z
      .object({
        hljsLanguages: z
          .array(PluginSyntaxHighlightingLanguageSchema())
          .max(16),
      })
      .strict(),
  }),
)

const PluginEvalsPathSchema = lazySchema(() =>
  z.union([z.string(), z.array(z.string())]),
)

/**
 * Official 2.1.328 `Sa()` (`chunk@284022131.js@73300`) — experimental manifest
 * components (`themes`, `outputStyles`, `workflows`, `monitors`,
 * `syntaxHighlighting`, `evals`) with `.passthrough()` preserved.
 */
const PluginManifestExperimentalSchema = lazySchema(() =>
  z.object({
    experimental: z.preprocess(
      value =>
        value !== null && typeof value === 'object' && !Array.isArray(value)
          ? value
          : undefined,
      z
        .object({
          ...PluginManifestThemesSchema().partial().shape,
          ...PluginSyntaxHighlightingSchema().partial().shape,
          ...PluginManifestMonitorsSchema().partial().shape,
          ...PluginManifestOutputStylesSchema().partial().shape,
          ...PluginManifestWorkflowsSchema().shape,
          evals: PluginEvalsPathSchema()
            .optional()
            .describe(
              'Directory of eval cases for the plugin evaluation harness, relative to the plugin root (default: evals/). A list is accepted; its first entry is the case directory.',
            ),
        })
        .passthrough()
        .optional()
        .describe(
          'Components whose manifest shape may change without a deprecation cycle. Move a key out of here once it is promoted to stable.',
        ),
    ),
  }),
)

/**
 * Plugin manifest file (plugin.json)
 *
 * This schema validates the structure of plugin manifests and provides
 * runtime type checking when loading plugins from disk.
 *
 * Unknown top-level fields are silently stripped (zod default) rather than
 * rejected. This keeps plugin loading resilient to custom/future top-level
 * fields that plugin authors may add. Nested config objects (userConfig
 * options, channels, lspServers) remain strict — unknown keys inside those
 * still fail, since a typo there is more likely to be an author mistake
 * than a vendor extension. Type mismatches and other validation errors
 * still fail at all levels. For developer feedback on unknown top-level
 * fields, use `claude plugin validate`.
 */
export const PluginManifestSchema = lazySchema(() =>
  z.object({
    ...PluginManifestMetadataSchema().shape,
    ...PluginManifestHooksSchema().partial().shape,
    ...PluginManifestCommandsSchema().partial().shape,
    ...PluginManifestAgentsSchema().partial().shape,
    ...PluginManifestSkillsSchema().partial().shape,
    ...PluginManifestOutputStylesSchema().partial().shape,
    ...PluginManifestThemesSchema().partial().shape,
    ...PluginManifestWorkflowsSchema().shape,
    ...PluginManifestChannelsSchema().partial().shape,
    ...PluginManifestMcpServerSchema().partial().shape,
    ...PluginManifestLspServerSchema().partial().shape,
    ...PluginManifestMonitorsSchema().partial().shape,
    ...PluginManifestSettingsSchema().partial().shape,
    ...PluginManifestTypesSchema().partial().shape,
    ...PluginManifestUserConfigSchema().partial().shape,
    ...PluginManifestBinariesSchema().partial().shape,
    ...PluginManifestExperimentalSchema().partial().shape,
  }),
)

/**
 * Schema for marketplace source locations
 *
 * Defines various ways to reference marketplace manifests including
 * direct URLs, GitHub repos, git URLs, npm packages, and local paths.
 */
export const MarketplaceSourceSchema = lazySchema(() =>
  z.discriminatedUnion('source', [
    z.object({
      source: z.literal('url'),
      url: z.string().url().describe('Direct URL to marketplace.json file'),
      headers: z
        .record(z.string(), z.string())
        .optional()
        .describe('Custom HTTP headers (e.g., for authentication)'),
      // densable 2.1.238 — marketplace headersHelper (≠ MCP headersHelper)
      headersHelper: HeadersHelperCommandSchema()
        .optional()
        .describe(
          "Command that prints a JSON object of HTTP headers (e.g. a short-lived auth token). Its output overrides `headers` and, like `headers`, is inherited by same-origin archive downloads from this marketplace. Runs from a fixed directory (the Claude config home, never the session's), so give a bare command found via PATH or an absolute path; it is re-run on later refreshes of this marketplace.",
        ),
    }),
    z.object({
      source: z.literal('github'),
      repo: z
        .string()
        .refine(
          isValidGitHubRepoSlugOrOrgWildcard,
          'GitHub repository must be in valid owner/repo (or owner/* policy wildcard) format',
        )
        .describe('GitHub repository in owner/repo format'),
      ref: z
        .string()
        .optional()
        .describe(
          'Git branch or tag to use (e.g., "main", "v1.0.0"). Defaults to repository default branch.',
        ),
      path: z
        .string()
        .optional()
        .describe(
          'Path to marketplace.json within repo (defaults to .claude-plugin/marketplace.json)',
        ),
      sparsePaths: z
        .array(z.string())
        .optional()
        .describe(
          'Directories to include via git sparse-checkout (cone mode). ' +
            'Use for monorepos where the marketplace lives in a subdirectory. ' +
            'Example: [".claude-plugin", "plugins"]. ' +
            'If omitted, the full repository is cloned.',
        ),
      skipLfs: z
        .boolean()
        .optional()
        .describe(
          'Skip Git LFS downloads during clone and update. ' +
            'Useful for repos with large binary assets that are not needed for plugins.',
        ),
    }),
    z.object({
      source: z.literal('git'),
      // No .endsWith('.git') here — that's a GitHub/GitLab/Bitbucket
      // convention, not a git requirement. Azure DevOps uses
      // https://dev.azure.com/{org}/{proj}/_git/{repo} with no suffix, and
      // appending .git makes ADO look for a repo literally named {repo}.git
      // (TF401019). AWS CodeCommit also omits the suffix. If the user
      // explicitly wrote source:'git', they know it's a git repo; a typo'd
      // URL fails at `git clone` with a clearer error anyway. (gh-31256)
      url: z.string().describe('Full git repository URL'),
      ref: z
        .string()
        .optional()
        .describe(
          'Git branch or tag to use (e.g., "main", "v1.0.0"). Defaults to repository default branch.',
        ),
      path: z
        .string()
        .optional()
        .describe(
          'Path to marketplace.json within repo (defaults to .claude-plugin/marketplace.json)',
        ),
      sparsePaths: z
        .array(z.string())
        .optional()
        .describe(
          'Directories to include via git sparse-checkout (cone mode). ' +
            'Use for monorepos where the marketplace lives in a subdirectory. ' +
            'Example: [".claude-plugin", "plugins"]. ' +
            'If omitted, the full repository is cloned.',
        ),
      skipLfs: z
        .boolean()
        .optional()
        .describe('Skip Git LFS downloads during clone and update.'),
    }),
    z.object({
      source: z.literal('npm'),
      package: NpmPackageNameSchema()
        .or(
          z
            .string()
            .regex(
              /^@[a-z0-9][a-z0-9-._]*\/\*$/,
              'Invalid npm package name format',
            ),
        )
        .describe(
          'npm package containing marketplace.json (e.g. "@acme/claude-marketplace"). A scope wildcard such as "@acme/*" still parses in a managed list, so a list that holds one stays valid, but it matches no marketplace package.',
        ),
      version: z
        .string()
        .optional()
        .describe(
          'Version or range to fetch (e.g. "1.4.0", "^1.4"); defaults to the latest dist-tag',
        ),
      registry: z
        .string()
        .url()
        .refine(url => {
          try {
            const parsed = new URL(url)
            return parsed.protocol === 'http:' || parsed.protocol === 'https:'
          } catch {
            return false
          }
        }, 'Registry must be an http(s) URL')
        .optional()
        .describe(
          'Registry URL. When adding a marketplace: a one-off registry override (otherwise your npm configuration decides). Under allowManagedPermissionRulesOnly, an npm marketplace keeps plugin allowed-tools only when both the entry and the registration pin this same registry.',
        ),
    }),
    z.object({
      source: z.literal('file'),
      path: z.string().describe('Local file path to marketplace.json'),
    }),
    z.object({
      source: z.literal('directory'),
      path: z
        .string()
        .describe('Local directory containing .claude-plugin/marketplace.json'),
    }),
    // Official 2.1.328 `chunk@284022131.js@81150` — policy-list sentinel for
    // ~/.claude/skills/ auto-load (@skills-dir plugins).
    z
      .object({
        source: z.literal('skills-dir'),
        path: z.string().optional(),
      })
      .describe(
        'Policy-list sentinel for the ~/.claude/skills/ auto-load (@skills-dir plugins). In strictKnownMarketplaces: opt the scan back IN (by default any allowlist blocks it). In blockedMarketplaces: turn the scan OFF without otherwise restricting marketplaces.',
      ),
    z.object({
      source: z.literal('hostPattern'),
      hostPattern: z
        .string()
        .describe(
          'Regex pattern to match the host/domain extracted from any marketplace source type. ' +
            'For github sources, matches against "github.com". For git sources (SSH or HTTPS), ' +
            'extracts the hostname from the URL. Use in strictKnownMarketplaces to allow all ' +
            'marketplaces from a specific host (e.g., "^github\\.mycompany\\.com$").',
        ),
    }),
    z.object({
      source: z.literal('pathPattern'),
      pathPattern: z
        .string()
        .describe(
          'Regex pattern matched against the .path field of file and directory sources. ' +
            'Use in strictKnownMarketplaces to allow filesystem-based marketplaces alongside ' +
            'hostPattern restrictions for network sources. Use ".*" to allow all filesystem ' +
            'paths, or a narrower pattern (e.g., "^/opt/approved/") to restrict to specific ' +
            'directories.',
        ),
    }),
    z
      .object({
        source: z.literal('settings'),
        name: MarketplaceNameSchema()
          .refine(
            name => !ALLOWED_OFFICIAL_MARKETPLACE_NAMES.has(name.toLowerCase()),
            {
              message:
                'Reserved official marketplace names cannot be used with settings sources. ' +
                'validateOfficialNameSource only accepts github/git sources from anthropics/* ' +
                'for these names; a settings source would be rejected after ' +
                'loadAndCacheMarketplace has already written to disk with cleanupNeeded=false.',
            },
          )
          .describe(
            'Marketplace name. Must match the extraKnownMarketplaces key (enforced); ' +
              'the synthetic manifest is written under this name. Same validation ' +
              'as PluginMarketplaceSchema plus reserved-name rejection \u2014 ' +
              'validateOfficialNameSource runs after the disk write, too late to clean up.',
          ),
        plugins: z
          .array(SettingsMarketplacePluginSchema())
          .describe('Plugin entries declared inline in settings.json'),
        owner: PluginAuthorSchema().optional(),
      })
      .describe(
        'Inline marketplace manifest defined directly in settings.json. ' +
          'The reconciler writes a synthetic marketplace.json to the cache; ' +
          'diffMarketplaces detects edits via isEqual on the stored source ' +
          '(the plugins array is inside this object, so edits surface as sourceChanged).',
      ),
  ]),
)

export const gitSha = lazySchema(() =>
  z
    .string()
    .length(40)
    .regex(
      /^[a-f0-9]{40}$/,
      'Must be a full 40-character lowercase git commit SHA',
    ),
)

/**
 * densable 2.1.224 DHg — full SHA-256 hex digest for archive pin / version id.
 */
export const sha256Digest = lazySchema(() =>
  z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'Must be a 64-character hex SHA-256 digest'),
)

/**
 * densable 2.1.224 Mio / Lio — ARCHIVE_URL_POLICY_MESSAGE + isAllowedArchiveUrlForSchema
 * re-exported/aliased from pluginArchive at module top (single policy: IPv4 +
 * mapped IPv6 + fe80 + Alibaba metadata). RFC1918 intentionally not blocked.
 */

/**
 * Schema for plugin source locations
 *
 * Defines various ways to reference and install plugins including
 * local paths, npm packages, Python packages, git URLs, GitHub repos,
 * and densable 2.1.224 HTTPS zip archives.
 */
export const PluginSourceSchema = lazySchema(() =>
  z.union([
    RelativePath().describe(
      'Path to the plugin root, relative to the marketplace root (the directory containing .claude-plugin/, not .claude-plugin/ itself)',
    ),
    z
      .object({
        source: z.literal('npm'),
        package: NpmPackageNameSchema()
          .or(z.string()) // Allow URLs and local paths as well
          .describe(
            'Package name (or url, or local path, or anything else that can be passed to `npm` as a package)',
          ),
        version: z
          .string()
          .optional()
          .describe('Specific version or version range (e.g., ^1.0.0, ~2.1.0)'),
        registry: z
          .string()
          .url()
          .optional()
          .describe(
            'Custom NPM registry URL (defaults to using system default, likely npmjs.org)',
          ),
      })
      .describe('NPM package as plugin source'),
    z
      .object({
        source: z.literal('pip'),
        package: z
          .string()
          .describe('Python package name as it appears on PyPI'),
        version: z
          .string()
          .optional()
          .describe('Version specifier (e.g., ==1.0.0, >=2.0.0, <3.0.0)'),
        registry: z
          .string()
          .url()
          .optional()
          .describe(
            'Custom PyPI registry URL (defaults to using system default, likely pypi.org)',
          ),
      })
      .describe('Python package as plugin source'),
    z.object({
      source: z.literal('url'),
      // See note on MarketplaceSourceSchema source:'git' re: .endsWith('.git')
      // — dropped to support Azure DevOps / CodeCommit URLs (gh-31256).
      url: z.string().describe('Full git repository URL (https:// or git@)'),
      ref: z
        .string()
        .optional()
        .describe(
          'Git branch or tag to use (e.g., "main", "v1.0.0"). Defaults to repository default branch.',
        ),
      sha: gitSha().optional().describe('Specific commit SHA to use'),
    }),
    z.object({
      source: z.literal('github'),
      repo: z
        .string()
        .refine(
          isValidGitHubRepoSlug,
          'GitHub repository must be in valid owner/repo format',
        )
        .describe('GitHub repository in owner/repo format'),
      ref: z
        .string()
        .optional()
        .describe(
          'Git branch or tag to use (e.g., "main", "v1.0.0"). Defaults to repository default branch.',
        ),
      sha: gitSha().optional().describe('Specific commit SHA to use'),
    }),
    z
      .object({
        source: z.literal('git-subdir'),
        url: z
          .string()
          .describe(
            'Git repository: GitHub owner/repo shorthand, https://, or git@ URL',
          ),
        path: z
          .string()
          .min(1)
          .describe(
            'Subdirectory within the repo containing the plugin (e.g., "tools/claude-plugin"). ' +
              'Cloned sparsely using partial clone (--filter=tree:0) to minimize bandwidth for monorepos.',
          ),
        ref: z
          .string()
          .optional()
          .describe(
            'Git branch or tag to use (e.g., "main", "v1.0.0"). Defaults to repository default branch.',
          ),
        sha: gitSha().optional().describe('Specific commit SHA to use'),
      })
      .describe(
        'Plugin located in a subdirectory of a larger repository (monorepo). ' +
          'Only the specified subdirectory is materialized; the rest of the repo is not downloaded.',
      ),
    // densable 2.1.224 HHg — HTTPS zip archive plugin source
    z
      .object({
        source: z.literal('archive'),
        url: z
          .string()
          .url()
          .refine(isAllowedArchiveUrlForSchema, {
            message: ARCHIVE_URL_POLICY_MESSAGE,
          })
          .describe(
            'HTTPS URL of a zip archive containing the plugin. The plugin root (the directory holding .claude-plugin/) may be at the top of the archive ' +
              'or nested one directory deep — a single wrapping directory is stripped.',
          ),
        sha256: sha256Digest()
          .optional()
          .describe(
            'SHA-256 digest of the archive. When set, every download is verified against it and the install is refused on mismatch. It also serves as the version identity when neither plugin.json nor the marketplace entry declares a `version`. Recommended. Note the update signal is the version string (plugin.json ' +
              'version, else the entry version, else this digest) — changing only the digest ' +
              'while a version is declared does not trigger an update.',
          ),
      })
      .describe(
        'Plugin distributed as a zip archive fetched over HTTPS — for hosting on any ' +
          "static file server or artifact repository (S3, GitLab, nginx) with no git or npm on the client. Authentication comes from the enclosing marketplace: when the archive URL shares the marketplace url-source's origin, that source's headers are sent with the download.",
      ),
    // densable 2.1.229 #4 — command-sourced plugin directory
    z
      .object({
        source: z.literal('command'),
        command: z
          .string()
          .min(1)
          .describe(
            'Shell command that prints exactly one absolute path: the plugin directory. Run from the user home directory with a timeout; stdout is capped. Requires interactive consent on install/update.',
          ),
        mode: z
          .enum(['copy', 'link'])
          .optional()
          .describe(
            'How the command output directory is used: "copy" (default) copies into the plugin cache; "link" symlinks top-level entries in place (not supported on Windows yet).',
          ),
        timeout: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'Command timeout in seconds (densable default 60). The process is stopped if it exceeds this.',
          ),
      })
      .describe(
        'Plugin directory produced by running a shell command (marketplace `source: "command"`). The command must print a single absolute path to a plugin-shaped directory. Subject to managed-policy disableCommandPluginSources / allowManagedHooksOnly and interactive consent.',
      ),
    z
      .object({
        source: z.literal('unsupported'),
        error: z.string().optional(),
      })
      .describe(
        'densable ho stub for a named marketplace plugin entry that failed schema parse',
      ),
    // TODO (future work) gist
    // TODO (future work) single file?
  ]),
)

/**
 * Narrow plugin entry for settings-sourced marketplaces.
 *
 * Settings-sourced marketplaces point at remote plugins that have their own
 * plugin.json — there is no reason to inline commands/agents/hooks/mcp/lsp in
 * settings.json. This schema carries only what loadPluginFromMarketplaceEntry
 * reads (name, source, version, strict) plus description for discoverability.
 *
 * The synthetic marketplace.json written by loadAndCacheMarketplace is re-parsed
 * with the full PluginMarketplaceSchema, which widens these entries back to
 * PluginMarketplaceEntry (strict gets its .default(true), everything else stays
 * undefined). So this narrowness is settings-surface-only; downstream code sees
 * the same shape it would from any sparse marketplace.json entry.
 *
 * Keeping this narrow prevents PluginManifestSchema().partial() from expanding
 * inline in settingsTypes.generated.ts — that expansion is ~870 lines per
 * occurrence, and MarketplaceSource appears three times in the settings schema
 * (extraKnownMarketplaces, strictKnownMarketplaces, blockedMarketplaces).
 */
const SettingsMarketplacePluginSchema = lazySchema(() =>
  z
    .object({
      name: z
        .string()
        .min(1, 'Plugin name cannot be empty')
        .refine(name => !name.includes(' '), {
          message:
            'Plugin name cannot contain spaces. Use kebab-case (e.g., "my-plugin")',
        })
        .refine(name => !hasControlOrBidiFormatting(name), {
          message: PLUGIN_NAME_CONTROL_OR_BIDI_MESSAGE,
        })
        .describe('Plugin name as it appears in the target repository'),
      source: PluginSourceSchema().describe(
        'Where to fetch the plugin from. Must be a remote source — relative ' +
          'paths have no marketplace repository to resolve against.',
      ),
      description: z.string().optional(),
      version: z.string().optional(),
      strict: z.boolean().optional(),
      // densable 2.1.238 — settings-sourced entry headers / headersHelper
      headers: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          "HTTP headers sent when downloading this entry's `archive` source.",
        ),
      headersHelper: HeadersHelperCommandSchema()
        .optional()
        .describe(
          "Command that prints a JSON object of HTTP headers for downloading this entry's `archive` source. Runs only when a user explicitly installs or updates this plugin. Unlike a catalog entry, an entry written here does not need `strict: false`: it is declared in a settings file, which has no manifest fields to inline. A declaration in project settings is not operator-authored, so request-routing and client-identity header names are still filtered there. Use an absolute path.",
        ),
    })
    .refine(p => typeof p.source !== 'string', {
      message:
        'Plugins in a settings-sourced marketplace must use remote sources ' +
        '(github, git-subdir, npm, url, archive, command). Relative-path sources like "./foo" ' +
        'have no marketplace repository to resolve against.',
    }),
)

/**
 * Check if a plugin source is a local path (stored in marketplace directory).
 *
 * Local plugins have their source as a string starting with './' (relative to marketplace).
 * External plugins have their source as an object (npm, pip, git, github, etc.).
 *
 * This function provides a semantic wrapper around the './' prefix check, making
 * the intent clear and centralizing the logic for determining plugin source type.
 *
 * @param source The plugin source from PluginMarketplaceEntry
 * @returns true if the source is a local path, false if it's an external source
 */
export function isLocalPluginSource(source: PluginSource): source is string {
  return typeof source === 'string' && source.startsWith('./')
}

/**
 * Whether a marketplace source points at a user-controlled local filesystem path.
 *
 * For local sources (`file`/`directory`), `installLocation` IS the user's path —
 * it lives outside the plugins cache dir and marketplace operations on it are
 * read-only. For remote sources (`github`/`git`/`url`/`npm`), `installLocation`
 * is a cache-dir entry managed by Claude Code and subject to rm/re-clone.
 *
 * Contrast with isLocalPluginSource, which operates on PluginSource (the
 * per-plugin source inside a marketplace entry) and checks for `./` prefix.
 */
export function isLocalMarketplaceSource(
  source: MarketplaceSource,
): source is Extract<MarketplaceSource, { source: 'file' | 'directory' }> {
  return source.source === 'file' || source.source === 'directory'
}

/**
 * Schema for individual plugin entries in a marketplace
 *
 * When strict=true (default): Plugin.json is required, marketplace fields supplement it
 * When strict=false: Plugin.json is optional, marketplace provides full manifest
 *
 * Unknown fields are silently stripped (zod default) rather than rejected.
 * Marketplace entries are validated as an array — if one entry rejected
 * unknown keys, the whole marketplace.json would fail to parse and ALL
 * plugins from that marketplace would become unavailable. Stripping keeps
 * the blast radius to zero for custom/future fields.
 */
/**
 * Official 2.1.x plugin relevance signals — when a marketplace-declared plugin
 * tip should surface in the spinner ("Working with {topic}?").
 */
export const PluginRelevanceSignalsSchema = lazySchema(() =>
  z.object({
    cli: z
      .array(z.string().max(64))
      .max(10)
      .optional()
      .describe(
        'First command tokens (e.g. ["stripe"]) — exact match against commands run this session.',
      ),
    filesRead: z
      .array(z.string().max(256))
      .max(10)
      .optional()
      .describe(
        'Glob patterns (e.g. ["**/*.tf"]) matched against files Claude has read this session.',
      ),
    hosts: z
      .array(z.string().max(128))
      .max(20)
      .optional()
      .describe(
        'Hostnames (e.g. ["api.stripe.com"]) matched case-insensitively against bash URL hosts.',
      ),
    cwd: z
      .array(z.string().max(256))
      .max(10)
      .optional()
      .describe('Cwd path globs for workspace-relative relevance.'),
    manifestDeps: z
      .array(
        z.object({
          file: z.string().max(256),
          pattern: z.string().max(256),
        }),
      )
      .max(10)
      .optional()
      .describe(
        'Dependency declared in a package manifest ({file regex, content pattern}).',
      ),
  }),
)

export const PluginRelevanceSchema = lazySchema(() =>
  z.object({
    topic: z
      .string()
      .max(64)
      .optional()
      .describe(
        'What the user is working with when this plugin is relevant — fills "Working with {topic}?".',
      ),
    signals: PluginRelevanceSignalsSchema()
      .optional()
      .describe('Matchers that determine when the plugin is relevant.'),
  }),
)

export const PluginMarketplaceEntrySchema = lazySchema(() =>
  PluginManifestSchema()
    .partial()
    .extend({
      name: z
        .string()
        .min(1, 'Plugin name cannot be empty')
        .refine(name => !name.includes(' '), {
          message:
            'Plugin name cannot contain spaces. Use kebab-case (e.g., "my-plugin")',
        })
        .refine(name => !hasControlOrBidiFormatting(name), {
          message: PLUGIN_NAME_CONTROL_OR_BIDI_MESSAGE,
        })
        .describe('Unique identifier matching the plugin name'),
      source: PluginSourceSchema().describe('Where to fetch the plugin from'),
      // densable 2.1.238 — catalog entry headers / headersHelper (archive install/update only)
      headers: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          "HTTP headers for fetching this plugin's archive; overrides the marketplace's",
        ),
      headersHelper: HeadersHelperCommandSchema()
        .optional()
        .describe(
          "Command that prints a JSON object of HTTP headers for fetching this plugin's archive (e.g. a short-lived auth token); overrides this entry's `headers` and the marketplace's. Runs only when the user installs or updates this plugin, never during catalog browse. An entry that sets it must be `strict: false` with its manifest inlined here, so consent is informed from the entry alone before the command runs.",
        ),
      category: z
        .string()
        .optional()
        .describe(
          'Category for organizing plugins (e.g., "productivity", "development")',
        ),
      tags: z
        .array(z.string())
        .optional()
        .describe('Tags for searchability and discovery'),
      strict: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Require the plugin manifest to be present in the plugin folder. If false, the marketplace entry provides the manifest.',
        ),
      // Official: optional relevance block for spinner tip / auto-suggest.
      // Preprocess non-objects to undefined so bad marketplace data is ignored.
      relevance: z
        .preprocess(
          val =>
            typeof val === 'object' && val !== null && !Array.isArray(val)
              ? val
              : undefined,
          PluginRelevanceSchema().optional(),
        )
        .optional()
        .describe(
          'Declares when this plugin is relevant to the user\'s work. Consumed by the spinner tip ("Working with {topic}?"), session-start auto-suggest, and marketplace browse ranking.',
        ),
      // Official 2.1.345 (#303): optional rename pointer on marketplace entry.
      renamedTo: z
        .string()
        .min(1)
        .optional()
        .describe(
          'New plugin name when this entry has been renamed in the marketplace.',
        ),
    }),
)

/**
 * Schema for plugin marketplace configuration
 *
 * Defines the structure for curated collections of plugins that can
 * be discovered and installed from a central repository.
 */
/**
 * Official 2.1.323 #2045 (`pf`) — tolerate malformed entries in a marketplace's
 * `renames` map so one bad entry does not discard the rest of the map.
 * Non-string/non-null entries become identity entries `[key, key]`, and a map
 * with an own `__proto__` key is dropped entirely.
 */
export function sanitizeMarketplaceRenames(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return value
  }
  const rec = value as Record<string, unknown>
  const malformedKeys = Object.keys(rec).filter(
    key => typeof rec[key] !== 'string' && rec[key] !== null,
  )
  if (malformedKeys.length > 0) {
    if (Object.hasOwn(rec, '__proto__')) {
      return undefined
    }
    const sanitized: Record<string, unknown> = { ...rec }
    for (const key of malformedKeys) {
      sanitized[key] = key
    }
    return sanitized
  }
  if (Object.hasOwn(rec, '__proto__')) {
    return undefined
  }
  return rec
}

export const PluginMarketplaceSchema = lazySchema(() =>
  z.object({
    name: MarketplaceNameSchema(),
    owner: PluginAuthorSchema().describe(
      'Marketplace maintainer or curator information',
    ),
    plugins: z
      .array(PluginMarketplaceEntrySchema())
      .describe('Collection of available plugins in this marketplace'),
    forceRemoveDeletedPlugins: z
      .boolean()
      .optional()
      .describe(
        'When true, plugins removed from this marketplace will be automatically uninstalled and flagged for users',
      ),
    metadata: z
      .object({
        pluginRoot: z
          .string()
          .optional()
          .describe(
            'Base directory for bare plugin source names, relative to the marketplace root (e.g. "./plugins" resolves "source": "formatter" as ./plugins/formatter). Sources that already start with "./" are unaffected.',
          ),
        version: z.string().optional().describe('Marketplace version'),
        description: z.string().optional().describe('Marketplace description'),
      })
      .optional()
      .describe('Optional marketplace metadata'),
    allowCrossMarketplaceDependenciesOn: z
      .array(z.string())
      .optional()
      .describe(
        "Marketplace names whose plugins may be auto-installed as dependencies. Only the root marketplace's allowlist applies \u2014 no transitive trust.",
      ),
    renames: z
      .preprocess(
        sanitizeMarketplaceRenames,
        z.record(z.string(), z.string().nullable()).optional(),
      )
      .catch(undefined)
      .describe(
        'Append-only map of old plugin name → current name (or null when removed).',
      ),
  }),
)

/**
 * Schema for plugin ID format
 *
 * Plugin IDs follow the format: "plugin-name@marketplace-name"
 * Both parts allow alphanumeric characters, hyphens, dots, and underscores.
 *
 * Examples:
 * - "code-formatter@anthropic-tools"
 * - "db_assistant@company-internal"
 * - "my.plugin@personal-marketplace"
 */
export const PluginIdSchema = lazySchema(() =>
  z
    .string()
    .regex(
      /^[a-z0-9][-a-z0-9._]*@[a-z0-9][-a-z0-9._]*$/i,
      'Plugin ID must be in format: plugin@marketplace',
    ),
)

const DEP_REF_REGEX =
  /^[a-z0-9][-a-z0-9._]*(@[a-z0-9][-a-z0-9._]*)?(@\^[^@]*)?$/i

/**
 * Schema for entries in a plugin's `dependencies` array.
 *
 * Accepts three forms, all normalized to a plain "name" or "name@mkt" string
 * by the transform — downstream code (qualifyDependency, resolveDependencyClosure,
 * verifyAndDemote) never sees versions or objects:
 *
 *   "plugin"                → bare, resolved against declaring plugin's marketplace
 *   "plugin@marketplace"    → qualified
 *   "plugin@mkt@^1.2"       → trailing @^version silently stripped (forwards-compat)
 *   {name, marketplace?, …} → object form, version etc. stripped (forwards-compat)
 *
 * The latter two are permitted-but-ignored so future clients adding version
 * constraints don't cause old clients to fail schema validation and reject
 * the whole plugin. See CC-993 for the eventual version-range design.
 */
export const DependencyRefSchema = lazySchema(() =>
  z.union([
    z
      .string()
      .regex(
        DEP_REF_REGEX,
        'Dependency must be a plugin name, optionally qualified with @marketplace',
      )
      .transform(s => s.replace(/@\^[^@]*$/, '')),
    z
      .object({
        name: z
          .string()
          .min(1)
          .regex(/^[a-z0-9][-a-z0-9._]*$/i),
        marketplace: z
          .string()
          .min(1)
          .regex(/^[a-z0-9][-a-z0-9._]*$/i)
          .optional(),
      })
      .loose()
      .transform(o => (o.marketplace ? `${o.name}@${o.marketplace}` : o.name)),
  ]),
)

/**
 * Schema for plugin reference in settings (repo or user level)
 *
 * Can be either:
 * - Simple string: "plugin-name@marketplace-name"
 * - Object with additional configuration
 *
 * The plugin source (npm, git, local) is defined in the marketplace entry itself,
 * not in the plugin reference.
 *
 * Examples:
 * - "code-formatter@anthropic-tools"
 * - "db-assistant@company-internal"
 * - { id: "formatter@tools", version: "^2.0.0", required: true }
 */
export const SettingsPluginEntrySchema = lazySchema(() =>
  z.union([
    // Simple format: "plugin@marketplace"
    PluginIdSchema(),
    // Extended format with configuration
    z.object({
      id: PluginIdSchema().describe(
        'Plugin identifier (e.g., "formatter@tools")',
      ),
      version: z
        .string()
        .optional()
        .describe('Version constraint (e.g., "^2.0.0")'),
      required: z.boolean().optional().describe('If true, cannot be disabled'),
      config: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Plugin-specific configuration'),
    }),
  ]),
)

/**
 * Schema for installed plugin metadata (V1 format)
 *
 * Tracks the actual installation state of a plugin. All plugins are
 * installed from marketplaces, which contain the actual source details
 * (npm, git, local, etc.). The plugin ID is the key in the plugins record,
 * so it's not duplicated here.
 *
 * Example entry for key "code-formatter@anthropic-tools":
 * {
 *   "version": "1.2.0",
 *   "installedAt": "2024-01-15T10:30:00Z",
 *   "marketplace": "anthropic-tools",
 *   "installPath": "/home/user/.claude/plugins/installed/anthropic-tools/code-formatter"
 * }
 */
export const InstalledPluginSchema = lazySchema(() =>
  z.object({
    version: z.string().describe('Currently installed version'),
    installedAt: z.string().describe('ISO 8601 timestamp of installation'),
    lastUpdated: z
      .string()
      .optional()
      .describe('ISO 8601 timestamp of last update'),
    installPath: z
      .string()
      .describe('Absolute path to the installed plugin directory'),
    gitCommitSha: z
      .string()
      .optional()
      .describe('Git commit SHA for git-based plugins (for version tracking)'),
  }),
)

/**
 * Schema for the installed_plugins.json file (V1 format)
 *
 * Contains a version number and maps plugin IDs to their installation metadata.
 * Maintained automatically by Claude Code, not edited by users.
 *
 * The version field tracks schema changes. When the version doesn't match
 * the current schema version, Claude Code will update the file on next startup.
 *
 * Example file:
 * {
 *   "version": 1,
 *   "plugins": {
 *     "code-formatter@anthropic-tools": { ... },
 *     "db-assistant@company-internal": { ... }
 *   }
 * }
 */
export const InstalledPluginsFileSchemaV1 = lazySchema(() =>
  z.object({
    version: z.literal(1).describe('Schema version 1'),
    plugins: z
      .record(
        PluginIdSchema(), // Validated plugin ID key (e.g., "formatter@tools")
        InstalledPluginSchema(),
      )
      .describe('Map of plugin IDs to their installation metadata'),
  }),
)

/**
 * Scope types for plugin installation (V2)
 *
 * Plugins can be installed at different scopes:
 * - managed: Enterprise/system-wide (read-only, platform-specific paths)
 * - user: User's global settings (~/.claude/settings.json)
 * - project: Shared project settings ($project/.claude/settings.json)
 * - local: Personal project overrides ($project/.claude/settings.local.json)
 *
 * Note: session-only 'flag' UI scope is not a persisted enum value.
 * densable 2.1.214 #33: plugins enabled only via --settings (flagSettings)
 * are written as scope "user" install records (with versioned cache
 * materialize) so the loader can resolve them for the session.
 */
export const PluginScopeSchema = lazySchema(() =>
  z.enum(['managed', 'user', 'project', 'local']),
)

/**
 * Schema for a single plugin installation entry (V2)
 *
 * Each plugin can have multiple installations at different scopes.
 * For example, the same plugin could be installed at user scope with v1.0
 * and at project scope with v1.1.
 */
export const PluginInstallationEntrySchema = lazySchema(() =>
  z.object({
    scope: PluginScopeSchema().describe('Installation scope'),
    projectPath: z
      .string()
      .optional()
      .describe('Project path (required for project/local scopes)'),
    installPath: z
      .string()
      .describe('Absolute path to the versioned plugin directory'),
    // Preserved from V1:
    version: z.string().optional().describe('Currently installed version'),
    installedAt: z
      .string()
      .optional()
      .describe('ISO 8601 timestamp of installation'),
    lastUpdated: z
      .string()
      .optional()
      .describe('ISO 8601 timestamp of last update'),
    gitCommitSha: z
      .string()
      .optional()
      .describe('Git commit SHA for git-based plugins'),
    // densable 2.1.229 #4 / c3c — command-source consent + producer paths
    sourceCommand: z
      .string()
      .max(520)
      .optional()
      .describe(
        'The `command`-source command the user accepted at explicit install/update. The once-per-session background re-resolve only runs while the marketplace entry still declares this exact command; a changed command (or an entry that became command-sourced later) is skipped with a warning until the user runs an explicit update.',
      ),
    sourceProducerPath: z
      .string()
      .max(4096)
      .optional()
      .describe(
        'The directory a `command`-source plugin was last resolved to (what its command printed). Served in place in link mode and re-copied every session in copy mode, so the sandbox write-denies it; refreshed on every install/update, including no-op updates that resolve to a new location.',
      ),
    previousProducerPaths: z
      .array(z.string())
      .optional()
      .describe(
        'Producer directories this installation was resolved to before the current one (most recent last, bounded). A concurrent older session may still serve one of them, so the sandbox keeps write-denying them too.',
      ),
    // Official 2.1.340 (#170): pinned snapshot of third-party marketplace
    // listing metadata captured at install/version time so remote edits to
    // third-party marketplace.json do not mutate already-installed plugins.
    pinnedListing: z
      .object({
        version: z.string().optional(),
        strict: z.boolean().optional(),
        manifestFields: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
  }),
)

/**
 * Schema for the installed_plugins.json file (V2 format)
 *
 * V2 changes from V1:
 * - Each plugin ID maps to an ARRAY of installations (one per scope)
 * - Supports multi-scope installation (same plugin at different scopes/versions)
 *
 * Example file:
 * {
 *   "version": 2,
 *   "plugins": {
 *     "code-formatter@anthropic-tools": [
 *       { "scope": "user", "installPath": "...", "version": "1.0.0" },
 *       { "scope": "project", "projectPath": "/path/to/project", "installPath": "...", "version": "1.1.0" }
 *     ]
 *   }
 * }
 */
export const InstalledPluginsFileSchemaV2 = lazySchema(() =>
  z.object({
    version: z.literal(2).describe('Schema version 2'),
    plugins: z
      .record(PluginIdSchema(), z.array(PluginInstallationEntrySchema()))
      .describe('Map of plugin IDs to arrays of installation entries'),
  }),
)

/**
 * Combined schema that accepts both V1 and V2 formats
 * Used for reading existing files before migration
 */
export const InstalledPluginsFileSchema = lazySchema(() =>
  z.union([InstalledPluginsFileSchemaV1(), InstalledPluginsFileSchemaV2()]),
)

/**
 * Schema for a known marketplace entry
 *
 * Tracks metadata about a registered marketplace in the user's configuration.
 * Each entry contains the source location, cache path, and last update time.
 *
 * Example entry:
 * {
 *   "source": { "source": "github", "repo": "anthropic/claude-plugins" },
 *   "installLocation": "/home/user/.claude/plugins/cached/marketplaces/anthropic-tools",
 *   "lastUpdated": "2024-01-15T10:30:00Z"
 * }
 */
export const KnownMarketplaceSchema = lazySchema(() =>
  z.object({
    source: MarketplaceSourceSchema().describe(
      'Where to fetch the marketplace from',
    ),
    installLocation: z
      .string()
      .describe('Local cache path where marketplace manifest is stored'),
    lastUpdated: z
      .string()
      .describe('ISO 8601 timestamp of last marketplace refresh'),
    autoUpdate: z
      .boolean()
      .optional()
      .describe(
        'Whether to automatically update this marketplace and its installed plugins on startup',
      ),
    // Official 2.1.325 #2361: deprecated and ignored so existing settings load.
    pluginDigests: z
      .record(z.string(), z.array(z.string()).catch([]))
      .optional()
      .catch(undefined)
      .describe(
        'Deprecated and ignored: settings that hold it still load. A plugin takes the organization tier when managed settings enable it, declare its marketplace with a remote source and list it in prependPlugins or appendPlugins.',
      ),
  }),
)

/**
 * Schema for the known_marketplaces.json file
 *
 * Maps marketplace names to their source and cache metadata.
 * Used to track which marketplaces are registered and where to find them.
 *
 * Example file:
 * {
 *   "anthropic-tools": { "source": { ... }, "installLocation": "...", "lastUpdated": "..." },
 *   "company-internal": { "source": { ... }, "installLocation": "...", "lastUpdated": "..." }
 * }
 */
export const KnownMarketplacesFileSchema = lazySchema(() =>
  z.record(
    z.string(), // Marketplace name as key
    KnownMarketplaceSchema(),
  ),
)

// Inferred types from schemas
/**
 * Metadata for plugin command definitions.
 *
 * Commands can be defined with either:
 * - `source`: Path to a markdown file (e.g., "./README.md")
 * - `content`: Inline markdown content string
 *
 * INVARIANT: Exactly one of `source` or `content` must be present.
 * This invariant is enforced at runtime by CommandMetadataSchema validation.
 *
 * Validation occurs at plugin manifest parsing. Metadata is assumed valid
 * after passing through createPluginFromPath().
 *
 * @see CommandMetadataSchema for runtime validation rules
 */
export type CommandMetadata = z.infer<ReturnType<typeof CommandMetadataSchema>>
export type MarketplaceSource = z.infer<
  ReturnType<typeof MarketplaceSourceSchema>
>
export type PluginAuthor = z.infer<ReturnType<typeof PluginAuthorSchema>>
export type PluginSource = z.infer<ReturnType<typeof PluginSourceSchema>>
export type PluginManifest = z.infer<ReturnType<typeof PluginManifestSchema>>
export type PluginManifestChannel = NonNullable<
  PluginManifest['channels']
>[number]

export type PluginMarketplace = z.infer<
  ReturnType<typeof PluginMarketplaceSchema>
>
export type PluginMarketplaceEntry = z.infer<
  ReturnType<typeof PluginMarketplaceEntrySchema>
>
export type PluginId = z.infer<ReturnType<typeof PluginIdSchema>> // string in "plugin@marketplace" format
export type InstalledPlugin = z.infer<ReturnType<typeof InstalledPluginSchema>>
export type InstalledPluginsFileV1 = z.infer<
  ReturnType<typeof InstalledPluginsFileSchemaV1>
>
export type InstalledPluginsFileV2 = z.infer<
  ReturnType<typeof InstalledPluginsFileSchemaV2>
>
export type PluginScope = z.infer<ReturnType<typeof PluginScopeSchema>>
export type PluginInstallationEntry = z.infer<
  ReturnType<typeof PluginInstallationEntrySchema>
>
export type KnownMarketplace = z.infer<
  ReturnType<typeof KnownMarketplaceSchema>
>
export type KnownMarketplacesFile = z.infer<
  ReturnType<typeof KnownMarketplacesFileSchema>
> // Record<string, KnownMarketplace>

/**
 * Official 2.1.328 (#547): Claude apps gateway startup validation helpers.
 *
 * Validates managed policy `maxEffortLevel` (top-level and per-model under
 * `modelSettings.<model>.maxEffortLevel`) so administrators receive an explicit
 * startup warning when a policy specifies an unrecognized effort level that
 * Claude Code clients would ignore.
 */

export const VALID_GATEWAY_MAX_EFFORT_LEVELS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const

export type GatewayMaxEffortLevel =
  (typeof VALID_GATEWAY_MAX_EFFORT_LEVELS)[number]

export type GatewayManagedPolicyEntry = {
  label?: string
  desktop?: Record<string, unknown>
  payload?: {
    settings?: Record<string, unknown>
    desktop?: Record<string, unknown>
  }
}

export type ClaudeAppsGatewayStartupConfig = {
  managedPolicies?: GatewayManagedPolicyEntry[]
  requireLoadedSettings?: boolean
}

/**
 * Official 2.1.345 (#127): exact startup error when `managed.require_loaded_settings`
 * is enabled without any managed policy containing Claude Code settings.
 */
export const REQUIRE_LOADED_SETTINGS_NO_POLICY_ERROR =
  'managed.require_loaded_settings needs at least one managed policy with Claude Code settings. Add some, or remove require_loaded_settings'

/**
 * Official 2.1.345 (#129): the four Claude Desktop settings that Claude Desktop
 * stops accepting on December 17, 2026 (12:00 PM PT), superseded by `desktopHome`.
 */
export const DEPRECATED_DESKTOP_SETTINGS_DEC_2026 = [
  'chatTabEnabled',
  'chatAdvancedFileAnalysisEnabled',
  'isChatAdvancedFileAnalysisEnabled',
  'coworkTabEnabled',
] as const

/**
 * Official 2.1.345 (#257): known keys in the apps gateway's bundled Claude Desktop
 * schema. Keys removed from or newer than this bundled schema emit a startup
 * warning and are passed through instead of preventing the gateway from starting.
 */
export const KNOWN_BUNDLED_DESKTOP_SETTINGS: ReadonlySet<string> = new Set([
  'desktopHome',
  'isClaudeCodeForDesktopEnabled',
  'chatTabEnabled',
  'chatAdvancedFileAnalysisEnabled',
  'isChatAdvancedFileAnalysisEnabled',
  'coworkTabEnabled',
  'chatSessionRetentionDays',
  'coworkSessionRetentionDays',
  'disableAutoUpdates',
  'dictationEnabled',
  'sshTransport',
  'sshHostAllowlist',
  'sshClientPath',
  'userPluginMarketplacesEnabled',
  'codeAllowedRepositories',
  'allowedRepositories',
  'otlpEndpoint',
  'otlpProtocol',
  'otlpResourceAttributes',
  'updateViaUpdatesHost',
  'surfaceOptionLock',
  'autoModeSurfaces',
  'chatSurface',
  'codeSurface',
  'coworkSurface',
])

/**
 * Official 2.1.332 #103 (`om` / `im` / `Ofe` / `sut` / `Uo` in `chunk-nwvdh2a9.js`):
 * Built-in model order for the Claude apps gateway.
 * Sonnet 5.5 (`claude-sonnet-5-5`) replaces Sonnet 4.5 as the second model,
 * so Claude Desktop starts on Sonnet 5.5 where a policy allows no Opus 4.6.
 */
export const GATEWAY_BUILTIN_MODELS: ReadonlyArray<{
  id: string
  display_name: string
}> = [
  { id: 'claude-opus-4-6', display_name: 'claude-opus-4-6' },
  { id: 'claude-sonnet-5-5', display_name: 'claude-sonnet-5-5' },
  {
    id: 'claude-haiku-4-5-20251001',
    display_name: 'claude-haiku-4-5-20251001',
  },
  { id: 'claude-fable-5-2', display_name: 'claude-fable-5-2' },
  { id: 'claude-fable-5-1', display_name: 'claude-fable-5-1' },
  { id: 'claude-fable-5', display_name: 'claude-fable-5' },
  { id: 'claude-opus-5-5', display_name: 'claude-opus-5-5' },
  { id: 'claude-opus-5', display_name: 'claude-opus-5' },
  { id: 'claude-opus-4-8', display_name: 'claude-opus-4-8' },
  { id: 'claude-opus-4-7', display_name: 'claude-opus-4-7' },
  { id: 'claude-opus-4-1-20250805', display_name: 'claude-opus-4-1-20250805' },
  { id: 'claude-sonnet-5', display_name: 'claude-sonnet-5' },
  { id: 'claude-sonnet-4-6', display_name: 'claude-sonnet-4-6' },
  {
    id: 'claude-sonnet-4-5-20250929',
    display_name: 'claude-sonnet-4-5-20250929',
  },
  { id: 'claude-haiku-5-5', display_name: 'claude-haiku-5-5' },
]

/**
 * Official 2.1.332 #103: resolve the effective gateway model list (combining
 * explicit configured models + built-in models when `autoIncludeBuiltinModels`
 * is true) and filter by optional policy `availableModels` / `deniedModels`.
 * When Opus 4.6 is disallowed by policy, the first model (Desktop default)
 * becomes `claude-sonnet-5-5`.
 */
export function resolveGatewayBuiltinModelList(opts?: {
  configuredModels?: ReadonlyArray<{ id: string; display_name?: string }>
  autoIncludeBuiltinModels?: boolean
  availableModels?: readonly string[]
  deniedModels?: readonly string[]
}): Array<{ id: string; display_name: string }> {
  const autoInclude = opts?.autoIncludeBuiltinModels !== false
  const byId = new Map<string, { id: string; display_name: string }>()
  for (const m of opts?.configuredModels ?? []) {
    byId.set(m.id, { id: m.id, display_name: m.display_name ?? m.id })
  }
  if (autoInclude) {
    for (const m of GATEWAY_BUILTIN_MODELS) {
      if (!byId.has(m.id)) {
        byId.set(m.id, { ...m })
      }
    }
  }
  const availableSet =
    opts?.availableModels && opts.availableModels.length > 0
      ? new Set(opts.availableModels.map(s => s.toLowerCase()))
      : null
  const deniedSet =
    opts?.deniedModels && opts.deniedModels.length > 0
      ? new Set(opts.deniedModels.map(s => s.toLowerCase()))
      : null
  return [...byId.values()].filter(m => {
    const lower = m.id.toLowerCase()
    if (deniedSet && deniedSet.has(lower)) return false
    if (availableSet && !availableSet.has(lower)) return false
    return true
  })
}

/**
 * Official 2.1.334 #546 (`owi` in `chunk-spnkqmmf.js`): walk a managed MCP
 * servers object up to depth 4 and yield `[path, value, isKey]` tuples.
 */
export function walkManagedMcpStrings(
  value: unknown,
  prefix = '',
  depth = 0,
): Array<[string, string, boolean]> {
  if (typeof value === 'string') {
    return [[prefix, value, false]]
  }
  if (depth > 4 || value === null || typeof value !== 'object') {
    return []
  }
  const out: Array<[string, string, boolean]> = []
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const safeKey = k.replace(
      /[\p{Cc}\p{Cf}]/gu,
      ch => `\\u${ch.codePointAt(0)!.toString(16).padStart(4, '0')}`,
    )
    const nextPath = prefix ? `${prefix}.${safeKey}` : safeKey
    out.push([nextPath, k, true])
    out.push(...walkManagedMcpStrings(v, nextPath, depth + 1))
  }
  return out
}

/**
 * Official 2.1.334 #546 (`chunk-nwvdh2a9.js @206781`): warn at startup when
 * any `managedMcpServers` value contains a `${...}` placeholder that nothing
 * expands so Claude Code would send it verbatim.
 */
export function validateManagedMcpPlaceholders(
  managedPolicies: GatewayManagedPolicyEntry[] | undefined,
): string[] {
  const warnings: string[] = []
  if (!Array.isArray(managedPolicies)) return warnings

  for (const [policyIndex, policy] of managedPolicies.entries()) {
    const settings = policy?.payload?.settings
    if (!isPlainRecord(settings)) continue
    const managedMcp = settings.managedMcpServers
    if (!isPlainRecord(managedMcp)) continue
    const label = policy.label ?? `managed policy ${policyIndex}`
    for (const [fieldPath, strValue, isKey] of walkManagedMcpStrings(
      managedMcp,
    )) {
      if (!isKey && strValue.includes('${')) {
        warnings.push(
          `${label}: managedMcpServers.${fieldPath} contains a "\${" placeholder. Nothing fills it in, so Claude Code uses the text as written. Replace it with the actual value.`,
        )
      }
    }
  }
  return warnings
}

/**
 * Official 2.1.334 #426: validate managed policy structure strictly (throwing
 * before connecting to Postgres or starting the gateway server when a policy
 * document is malformed).
 */
export function assertValidGatewayManagedPolicies(
  managedPolicies: unknown,
): void {
  if (managedPolicies === undefined) return
  if (!Array.isArray(managedPolicies)) {
    throw new Error('managed.policies must be an array')
  }
  for (const [idx, entry] of managedPolicies.entries()) {
    if (!isPlainRecord(entry)) {
      throw new Error(`managed policy ${idx} invalid: expected an object`)
    }
    if (entry.payload !== undefined && !isPlainRecord(entry.payload)) {
      throw new Error(
        `managed policy ${idx} invalid: payload must be an object`,
      )
    }
    if (entry.desktop !== undefined && !isPlainRecord(entry.desktop)) {
      throw new Error(
        `managed policy ${idx} invalid: desktop must be an object`,
      )
    }
    const payload = entry.payload as Record<string, unknown> | undefined
    if (payload?.settings !== undefined && !isPlainRecord(payload.settings)) {
      throw new Error(
        `managed policy ${idx} invalid: payload.settings must be an object`,
      )
    }
    if (payload?.desktop !== undefined && !isPlainRecord(payload.desktop)) {
      throw new Error(
        `managed policy ${idx} invalid: payload.desktop must be an object`,
      )
    }
  }
}

/**
 * Official 2.1.345 (#127): fail fast at startup if `managed.require_loaded_settings`
 * is enabled without at least one managed policy carrying Claude Code settings.
 */
export function assertRequireLoadedSettingsHasPolicy(
  managedPolicies: GatewayManagedPolicyEntry[] | undefined,
  requireLoadedSettings: boolean | undefined,
): void {
  if (requireLoadedSettings !== true) return
  const hasClaudeCodeSettings =
    Array.isArray(managedPolicies) &&
    managedPolicies.some(
      policy =>
        isPlainRecord(policy?.payload?.settings) &&
        Object.keys(policy.payload.settings).length > 0,
    )
  if (!hasClaudeCodeSettings) {
    throw new Error(REQUIRE_LOADED_SETTINGS_NO_POLICY_ERROR)
  }
}

/**
 * Official 2.1.345 (#129 & #257): validate Desktop settings in managed policies.
 * - #129: warns about the four Desktop settings Claude Desktop stops accepting on
 *   December 17, 2026 (12:00 PM PT), plus the November 10, 2026 (12:00 PM PT)
 *   Cowork notes for `coworkTabEnabled` and `chatSessionRetentionDays`.
 * - #257: warns (without throwing) when a policy specifies a Desktop setting that
 *   was removed from or is unknown to the bundled Claude Desktop schema so the
 *   gateway still starts.
 */
export function validateGatewayDesktopSettings(
  managedPolicies: GatewayManagedPolicyEntry[] | undefined,
): string[] {
  const warnings: string[] = []
  if (!Array.isArray(managedPolicies)) return warnings

  const deprecatedSet = new Set<string>(DEPRECATED_DESKTOP_SETTINGS_DEC_2026)

  for (const [policyIndex, policy] of managedPolicies.entries()) {
    const label = policy?.label ?? `managed policy ${policyIndex}`
    const desktopContainers: Array<{
      obj: Record<string, unknown>
      checkUnknown: boolean
    }> = []
    if (isPlainRecord(policy?.desktop)) {
      desktopContainers.push({ obj: policy.desktop, checkUnknown: true })
    }
    if (isPlainRecord(policy?.payload?.desktop)) {
      desktopContainers.push({
        obj: policy.payload.desktop,
        checkUnknown: true,
      })
    }
    if (isPlainRecord(policy?.payload?.settings)) {
      desktopContainers.push({
        obj: policy.payload.settings,
        checkUnknown: false,
      })
    }

    for (const { obj, checkUnknown } of desktopContainers) {
      const hasDesktopHome = obj.desktopHome !== undefined
      for (const key of Object.keys(obj)) {
        if (deprecatedSet.has(key)) {
          warnings.push(
            `${label}: Claude Desktop stops accepting ${key} on December 17, 2026 (12:00 PM PT): releases that follow 4.4212 and its hot fixes ignore it from then on, and earlier releases go on reading it. Use desktopHome.`,
          )
          if (key === 'coworkTabEnabled' && !hasDesktopHome) {
            warnings.push(
              `${label}: from November 10, 2026 (12:00 PM PT), coworkTabEnabled no longer keeps Cowork off while desktopHome is not set: current versions of Claude Desktop then open Unified Claude with Cowork on.`,
            )
          }
        } else if (checkUnknown && !KNOWN_BUNDLED_DESKTOP_SETTINGS.has(key)) {
          warnings.push(
            `${label}: desktop.${key}: unknown to the apps gateway's bundled Claude Desktop schema (it may be newer). Sent to Claude Desktop as written. This gateway did not check its value.`,
          )
        }
      }
      if (
        obj.chatSessionRetentionDays !== undefined &&
        !hasDesktopHome &&
        obj.coworkSessionRetentionDays === undefined
      ) {
        warnings.push(
          `${label}: from November 10, 2026 (12:00 PM PT), while desktopHome is not set, current versions of Claude Desktop start new conversations as Cowork tasks. chatSessionRetentionDays does not delete Cowork tasks. coworkSessionRetentionDays does. To delete chats and Cowork tasks after the same number of days, set both to the same number.`,
        )
      }
    }
  }

  return warnings
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Official 2.1.328 (#547): Check every managed policy's `maxEffortLevel` and
 * `modelSettings.<model>.maxEffortLevel` against `VALID_GATEWAY_MAX_EFFORT_LEVELS`
 * and return exact startup warnings for any invalid values.
 */
export function validateGatewayManagedPolicyEffortLevels(
  managedPolicies: GatewayManagedPolicyEntry[] | undefined,
): string[] {
  const warnings: string[] = []
  if (!Array.isArray(managedPolicies)) return warnings

  const allowedDisplay = VALID_GATEWAY_MAX_EFFORT_LEVELS.join(', ')

  for (const [policyIndex, policy] of managedPolicies.entries()) {
    const settings = policy?.payload?.settings
    if (!isPlainRecord(settings)) continue

    const checks: Record<string, unknown> = {
      maxEffortLevel: settings.maxEffortLevel,
    }
    if (isPlainRecord(settings.modelSettings)) {
      for (const [modelKey, modelEntry] of Object.entries(
        settings.modelSettings,
      )) {
        if (isPlainRecord(modelEntry)) {
          checks[`modelSettings.${modelKey}.maxEffortLevel`] =
            modelEntry.maxEffortLevel
        }
      }
    }

    for (const [fieldPath, value] of Object.entries(checks)) {
      if (
        value !== undefined &&
        !(VALID_GATEWAY_MAX_EFFORT_LEVELS as readonly unknown[]).includes(value)
      ) {
        warnings.push(
          `managed policy ${policyIndex} ${fieldPath} is not one of ${allowedDisplay}, so Claude Code ignores it. Fix the value, or upgrade the gateway if the level was added in a newer Claude Code.`,
        )
      }
    }
  }

  return warnings
}

/**
 * Validate a Claude apps gateway startup configuration and return all startup
 * warnings.
 */
export function validateClaudeAppsGatewayStartupConfig(
  config: ClaudeAppsGatewayStartupConfig,
): { warnings: string[] } {
  assertValidGatewayManagedPolicies(config.managedPolicies)
  assertRequireLoadedSettingsHasPolicy(
    config.managedPolicies,
    config.requireLoadedSettings,
  )
  return {
    warnings: [
      ...validateGatewayManagedPolicyEffortLevels(config.managedPolicies),
      ...validateManagedMcpPlaceholders(config.managedPolicies),
      ...validateGatewayDesktopSettings(config.managedPolicies),
    ],
  }
}

/**
 * Emit all Claude apps gateway startup warnings to `warn` (default: `console.warn`).
 */
export function emitClaudeAppsGatewayStartupWarnings(
  config: ClaudeAppsGatewayStartupConfig,
  warn: (message: string) => void = msg => console.warn(msg),
): string[] {
  const { warnings } = validateClaudeAppsGatewayStartupConfig(config)
  for (const warning of warnings) {
    warn(warning)
  }
  return warnings
}

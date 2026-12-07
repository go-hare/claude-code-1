// ---------------------------------------------------------------------------
// #78: Exclude `enabledPlugins` from dangerous managed settings consent check
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export type DangerousManagedSettingsSummary = {
  shellSettings: string[]
  envVars: string[]
  sandboxSettings: string[]
  isolationSettings: string[]
  hasHooks: boolean
  payloadSlots: string[]
}

const DANGEROUS_SHELL_KEYS = [
  'apiKeyHelper',
  'awsCredentialExport',
  'awsAuthRefresh',
  'gcpAuthRefresh',
  'statusLine',
  'fileSuggestion',
  'otelHeadersHelper',
] as const

const DANGEROUS_SANDBOX_KEYS = ['sandbox'] as const
const DANGEROUS_ISOLATION_KEYS = ['isolation', 'worktree'] as const

/**
 * #78 (gold `TW` in chunk-0tke9r7c.js): extracts only dangerous managed
 * settings that warrant user approval. `enabledPlugins` is explicitly excluded.
 */
export function extractDangerousManagedSettings(
  settings: Record<string, unknown> | null | undefined,
): DangerousManagedSettingsSummary {
  const summary: DangerousManagedSettingsSummary = {
    shellSettings: [],
    envVars: [],
    sandboxSettings: [],
    isolationSettings: [],
    hasHooks: false,
    payloadSlots: [],
  }
  if (!isPlainRecord(settings)) return summary
  for (const key of DANGEROUS_SHELL_KEYS) {
    if (
      settings[key] !== undefined &&
      settings[key] !== null &&
      settings[key] !== ''
    ) {
      summary.shellSettings.push(key)
    }
  }
  if (isPlainRecord(settings.env) && Object.keys(settings.env).length > 0) {
    summary.envVars.push(...Object.keys(settings.env))
  }
  for (const key of DANGEROUS_SANDBOX_KEYS) {
    if (settings[key] !== undefined) summary.sandboxSettings.push(key)
  }
  for (const key of DANGEROUS_ISOLATION_KEYS) {
    if (settings[key] !== undefined) summary.isolationSettings.push(key)
  }
  if (isPlainRecord(settings.hooks) && Object.keys(settings.hooks).length > 0) {
    summary.hasHooks = true
  }
  return summary
}

export function hasDangerousManagedSettings(
  settings: Record<string, unknown> | null | undefined,
): boolean {
  const s = extractDangerousManagedSettings(settings)
  return (
    s.shellSettings.length > 0 ||
    s.envVars.length > 0 ||
    s.sandboxSettings.length > 0 ||
    s.isolationSettings.length > 0 ||
    s.hasHooks ||
    s.payloadSlots.length > 0
  )
}

/**
 * #78 (gold `sCe(TW(settings)) === false`): returns `true` when managed settings
 * only configure plugin enablement (`enabledPlugins`) and carry NO dangerous
 * settings — so the managed-settings approval dialog does NOT need to show.
 */
export function isPluginOnlyManagedSettings(
  settings: Record<string, unknown> | null | undefined,
): boolean {
  if (!isPlainRecord(settings)) return false
  if (hasDangerousManagedSettings(settings)) return false
  return isPlainRecord(settings.enabledPlugins)
}

// ---------------------------------------------------------------------------
// #78: Exclude `enabledPlugins` from dangerous managed settings consent check
// Official 2.1.337 `TW` / `nl` (chunk-0tke9r7c.js) + `Qpc`/`lAl` (chunk-3kxn882a.js)
// ---------------------------------------------------------------------------

import {
  DANGEROUS_SANDBOX_SHELL_KEYS,
  type DangerousSandboxQeProjection,
  extractSandboxShellSettingValue,
  projectDangerousSandboxQeSettings,
} from '../sandbox/dangerousSandboxQe.js'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export const GATEWAY_AUTO_ALLOW_SANDBOX_APPROVAL_REASON =
  'sandbox.autoAllowBashIfSandboxed would run commands the operator never granted'

export type DangerousManagedSettingsSummary = {
  shellSettings: string[]
  envVars: string[]
  sandboxSettings: string[]
  sandboxProjections: Record<string, DangerousSandboxQeProjection>
  isolationSettings: string[]
  hasHooks: boolean
  payloadSlots: string[]
  approvalReasons?: string[]
}

/**
 * Official 2.1.353: returns true when managed settings (e.g. from a gateway)
 * turn on `sandbox.autoAllowBashIfSandboxed`, which requires user approval.
 */
export function requiresGatewaySandboxAutoAllowApproval(
  settings: Record<string, unknown> | null | undefined,
): boolean {
  if (!isPlainRecord(settings) || !isPlainRecord(settings.sandbox)) {
    return false
  }
  return settings.sandbox.autoAllowBashIfSandboxed === true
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

const DANGEROUS_ISOLATION_KEYS = ['isolation', 'worktree'] as const

/**
 * #78 (gold `TW` in chunk-0tke9r7c.js): extracts only dangerous managed
 * settings that warrant user approval. `enabledPlugins` is explicitly excluded,
 * and `sandbox` is projected through fine-grained `Qpc` weakening keys + `lAl`
 * executable overrides rather than a coarse top-level `sandbox` flag.
 */
export function extractDangerousManagedSettings(
  settings: Record<string, unknown> | null | undefined,
): DangerousManagedSettingsSummary {
  const summary: DangerousManagedSettingsSummary = {
    shellSettings: [],
    envVars: [],
    sandboxSettings: [],
    sandboxProjections: {},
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
  if (isPlainRecord(settings.sandbox)) {
    for (const shellKey of DANGEROUS_SANDBOX_SHELL_KEYS) {
      if (extractSandboxShellSettingValue(settings.sandbox[shellKey])) {
        summary.shellSettings.push(`sandbox.${shellKey}`)
      }
    }
    const projected = projectDangerousSandboxQeSettings(settings.sandbox)
    const enabled = settings.sandbox.enabled
    const enabledPlatforms = settings.sandbox.enabledPlatforms
    const attachMeta = (value: unknown): DangerousSandboxQeProjection => ({
      value,
      ...(enabled !== undefined ? { enabled } : {}),
      ...(enabledPlatforms !== undefined ? { enabledPlatforms } : {}),
    })
    // Official 2.1.353: turning on sandbox.autoAllowBashIfSandboxed via
    // gateway/managed settings requires user approval.
    if (settings.sandbox.autoAllowBashIfSandboxed === true) {
      projected['sandbox.autoAllowBashIfSandboxed'] = attachMeta(true)
      summary.approvalReasons = [
        ...(summary.approvalReasons ?? []),
        GATEWAY_AUTO_ALLOW_SANDBOX_APPROVAL_REASON,
      ]
    }
    if (settings.sandbox.allowNewRepositories === true) {
      projected['sandbox.allowNewRepositories'] = attachMeta(true)
    }
    if (
      isPlainRecord(settings.sandbox.network) &&
      Array.isArray(settings.sandbox.network.allowLocalPorts) &&
      settings.sandbox.network.allowLocalPorts.length > 0
    ) {
      projected['sandbox.network.allowLocalPorts'] = attachMeta(
        settings.sandbox.network.allowLocalPorts,
      )
    }
    summary.sandboxProjections = projected
    summary.sandboxSettings.push(...Object.keys(projected))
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

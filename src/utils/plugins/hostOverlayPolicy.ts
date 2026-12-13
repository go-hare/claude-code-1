/**
 * Pure leaf helpers for embedding-host managed-settings overlays
 * (Official 2.1.328 #546 — `bbt` / `Yyr` / `xr`).
 *
 * Kept free of `settings/settings.ts` imports so `settings.ts` →
 * `hostModelOverlay.ts` → `hostOverlayPolicy.ts` stays strictly acyclic
 * while `pluginPolicy.ts` re-exports the full public surface.
 */

export const POLICY_MOD_PLUGIN_ID = 'policy@builtin'
export const LEGACY_POLICY_MOD_PLUGIN_IDS = ['sec-default@builtin'] as const

export const HOST_OVERLAY_MANAGED_SETTINGS = Object.freeze([
  'allowManagedHooksOnly',
  'disableAllHooks',
  'disableCommandPluginSources',
] as const)

export const HOST_OVERLAY_POLICY_MOD_OPTIONS = Object.freeze([
  'allowManagedModsOnly',
  'forceHotReloadPrompt',
] as const)

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidPolicyModOptionValue(value: unknown): boolean {
  return (
    value !== false &&
    (['string', 'number', 'boolean'].includes(typeof value) ||
      (Array.isArray(value) && value.every(item => typeof item === 'string')))
  )
}

export function getNestedPolicyRecordValue(
  root: Record<string, unknown> | null | undefined,
  path: readonly string[],
): unknown {
  let cur: unknown = root
  for (const key of path) {
    if (!isPlainRecord(cur)) return undefined
    cur = cur[key]
  }
  return cur
}

function setNestedValue(
  root: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): void {
  let cur: Record<string, unknown> = root
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i]!
    const existing = cur[key]
    const next: Record<string, unknown> = isPlainRecord(existing)
      ? { ...existing }
      : {}
    cur[key] = next
    cur = next
  }
  cur[path[path.length - 1]!] = value
}

/**
 * Official `bbt` — extract allowed policy-plugin options (`allowManagedModsOnly`,
 * `forceHotReloadPrompt`) from an embedding host's overlay settings, honoring
 * legacy `sec-default@builtin` and canonical `policy@builtin` (canonical wins).
 */
export function extractHostOverlayPolicyModConfigs(
  hostSettings: Record<string, unknown> | null | undefined,
): Record<string, { options: Record<string, unknown> }> | undefined {
  if (!isPlainRecord(hostSettings)) return undefined
  const merged = new Map<string, unknown>()
  for (const pluginId of [
    ...LEGACY_POLICY_MOD_PLUGIN_IDS,
    POLICY_MOD_PLUGIN_ID,
  ]) {
    const opts = getNestedPolicyRecordValue(hostSettings, [
      'pluginConfigs',
      pluginId,
      'options',
    ])
    if (!isPlainRecord(opts)) continue
    for (const [key, val] of Object.entries(opts)) {
      if (val === false || isValidPolicyModOptionValue(val)) {
        merged.set(key, val)
      }
    }
  }
  const options: Record<string, unknown> = {}
  for (const key of HOST_OVERLAY_POLICY_MOD_OPTIONS) {
    const val = merged.get(key)
    if (isValidPolicyModOptionValue(val)) {
      options[key] = val
    }
  }
  return Object.keys(options).length > 0
    ? { [POLICY_MOD_PLUGIN_ID]: { options } }
    : undefined
}

/**
 * Official `Yyr` — build the managed-settings overlay contributed by an
 * embedding host app (`allowManagedHooksOnly`, `disableAllHooks`,
 * `disableCommandPluginSources`, plus `pluginConfigs['policy@builtin'].options`).
 */
export function buildHostOverlayManagedSettings(
  hostSettings: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!isPlainRecord(hostSettings)) return {}
  const out: Record<string, unknown> = {}
  for (const key of HOST_OVERLAY_MANAGED_SETTINGS) {
    if (hostSettings[key] === true) {
      out[key] = true
    }
  }
  const pluginConfigs = extractHostOverlayPolicyModConfigs(hostSettings)
  if (pluginConfigs !== undefined) {
    out.pluginConfigs = pluginConfigs
  }
  return Object.keys(out).length > 0
    ? { ...out, managedSourcesBehavior: 'merge' }
    : {}
}

/**
 * Official `xr` — apply an embedding host's managed-settings overlay onto
 * admin managed settings. Any option explicitly configured by the admin's
 * managed settings still wins (including an admin setting
 * `allowManagedModsOnly: false` to override a host overlay's `true`).
 */
export function mergeManagedSettingsWithHostOverlay(
  adminManagedSettings: Record<string, unknown> | null | undefined,
  hostOverlaySettings: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const admin = isPlainRecord(adminManagedSettings) ? adminManagedSettings : {}
  const host = buildHostOverlayManagedSettings(hostOverlaySettings)
  if (Object.keys(host).length === 0) return admin

  const result: Record<string, unknown> = { ...admin }
  let appliedAny = false

  for (const key of HOST_OVERLAY_MANAGED_SETTINGS) {
    if (host[key] === true && admin[key] === undefined) {
      result[key] = true
      appliedAny = true
    }
  }

  for (const key of HOST_OVERLAY_POLICY_MOD_OPTIONS) {
    const hostVal = getNestedPolicyRecordValue(host, [
      'pluginConfigs',
      POLICY_MOD_PLUGIN_ID,
      'options',
      key,
    ])
    if (!isValidPolicyModOptionValue(hostVal)) continue
    const adminVal =
      getNestedPolicyRecordValue(admin, [
        'pluginConfigs',
        POLICY_MOD_PLUGIN_ID,
        'options',
        key,
      ]) ??
      getNestedPolicyRecordValue(admin, [
        'pluginConfigs',
        LEGACY_POLICY_MOD_PLUGIN_IDS[0],
        'options',
        key,
      ])
    // Admin's explicit managed setting (true or false) always wins over host overlay
    if (adminVal === undefined) {
      setNestedValue(
        result,
        ['pluginConfigs', POLICY_MOD_PLUGIN_ID, 'options', key],
        hostVal,
      )
      appliedAny = true
    }
  }

  if (appliedAny) {
    result.managedSourcesBehavior = 'merge'
  }
  return result
}

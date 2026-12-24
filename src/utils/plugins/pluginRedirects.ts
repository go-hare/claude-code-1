/**
 * Official 2.1.352/2.1.353: Managed `pluginRedirects` setting.
 *
 * Organizations can redirect users from an existing plugin (`old@marketplace`)
 * to a vetted copy in a marketplace they manage (`new@org-marketplace`),
 * preserving enabled state and non-secret options without copying secrets.
 */

import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../settings/settings.js'

export type PluginRedirectSpec =
  | string
  | {
      target: string
    }

export type PluginRedirectsMap = Record<string, string>

export type AppliedPluginRedirect = {
  from: string
  to: string
  preservedEnabled: boolean | string[] | undefined
  copiedNonSecretOptionKeys: string[]
}

export type ApplyPluginRedirectsResult = {
  redirected: AppliedPluginRedirect[]
  skipped: string[]
}

const VALID_PLUGIN_ID_RE = /^[^@\s/]+@[^@\s/]+$/

const SECRET_OPTION_KEY_RE =
  /(?:secret|token|password|passwd|pwd|api[_-]?key|private[_-]?key|credential|auth)/i

function isValidPluginId(id: unknown): id is string {
  return typeof id === 'string' && VALID_PLUGIN_ID_RE.test(id.trim())
}

/**
 * Parse managed `pluginRedirects` entries from policy settings (or an injected
 * settings object for pure unit tests). Drops malformed or self-referential
 * entries.
 */
export function parseManagedPluginRedirects(
  rawRedirects: unknown,
): PluginRedirectsMap {
  if (
    !rawRedirects ||
    typeof rawRedirects !== 'object' ||
    Array.isArray(rawRedirects)
  ) {
    return {}
  }
  const out: PluginRedirectsMap = {}
  for (const [rawFrom, rawSpec] of Object.entries(
    rawRedirects as Record<string, unknown>,
  )) {
    const from = rawFrom.trim()
    if (!isValidPluginId(from)) continue
    let to: string | undefined
    if (typeof rawSpec === 'string') {
      to = rawSpec.trim()
    } else if (
      rawSpec &&
      typeof rawSpec === 'object' &&
      !Array.isArray(rawSpec) &&
      typeof (rawSpec as { target?: unknown }).target === 'string'
    ) {
      to = (rawSpec as { target: string }).target.trim()
    }
    if (!to || !isValidPluginId(to) || to === from) continue
    out[from] = to
  }
  return out
}

/**
 * Read active managed `pluginRedirects` from `policySettings`.
 */
export function getManagedPluginRedirects(
  policySettings?: Record<string, unknown> | null,
): PluginRedirectsMap {
  const settings =
    policySettings !== undefined
      ? policySettings
      : (getSettingsForSource('policySettings') as Record<
          string,
          unknown
        > | null)
  if (!settings || typeof settings !== 'object') return {}
  return parseManagedPluginRedirects(settings.pluginRedirects)
}

/**
 * Follow redirect chain (with cycle protection) to the final vetted target
 * plugin ID. Returns undefined if `pluginId` has no redirect or forms a cycle.
 */
export function resolvePluginRedirectTarget(
  pluginId: string,
  redirects: PluginRedirectsMap = getManagedPluginRedirects(),
  maxHops = 8,
): string | undefined {
  let current = pluginId
  const visited = new Set<string>([pluginId])
  let hopped = false
  for (let i = 0; i < maxHops; i++) {
    const next = redirects[current]
    if (!next) break
    if (visited.has(next)) return undefined
    visited.add(next)
    current = next
    hopped = true
  }
  return hopped ? current : undefined
}

/**
 * Official 2.1.353: returns true when `pluginId` is covered by a managed
 * `pluginRedirects` rule so delisted-plugin cleanup (`forceRemoveDeletedPlugins`)
 * does not wipe its settings/options before redirect migration completes.
 */
export function isPluginCoveredByRedirect(
  pluginId: string,
  redirects: PluginRedirectsMap = getManagedPluginRedirects(),
): boolean {
  return resolvePluginRedirectTarget(pluginId, redirects) !== undefined
}

/**
 * Extract only non-secret option entries from a plugin's saved `options` map.
 * If a manifest `userConfig` schema is provided, respects `sensitive === true`;
 * also filters out keys matching common secret naming patterns as defense in depth.
 */
export function filterNonSecretPluginOptions(
  options: Record<string, unknown> | undefined,
  sensitiveKeys?: ReadonlySet<string>,
): Record<string, unknown> {
  if (!options || typeof options !== 'object') return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(options)) {
    if (sensitiveKeys?.has(key)) continue
    if (SECRET_OPTION_KEY_RE.test(key)) continue
    out[key] = value
  }
  return out
}

/**
 * Apply managed `pluginRedirects` to user settings (`enabledPlugins` +
 * `pluginConfigs` non-secret `options`).
 *
 * Preserves enabled state and non-secret options on the target vetted plugin
 * without ever copying secrets across plugin identities.
 */
export function applyManagedPluginRedirects(opts?: {
  redirects?: PluginRedirectsMap
  sensitiveKeysByPlugin?: ReadonlyMap<string, ReadonlySet<string>>
  readUserSettings?: () => {
    enabledPlugins?: Record<string, boolean | string[]>
    pluginConfigs?: Record<string, { options?: Record<string, unknown> }>
  } | null
  writeUserSettings?: (patch: {
    enabledPlugins?: Record<string, boolean | string[] | undefined>
    pluginConfigs?: Record<
      string,
      { options?: Record<string, unknown> } | undefined
    >
  }) => void
}): ApplyPluginRedirectsResult {
  const redirects = opts?.redirects ?? getManagedPluginRedirects()
  const redirected: AppliedPluginRedirect[] = []
  const skipped: string[] = []
  const redirectEntries = Object.keys(redirects)
  if (redirectEntries.length === 0) {
    return { redirected, skipped }
  }

  const currentSettings =
    opts?.readUserSettings !== undefined
      ? opts.readUserSettings()
      : (getSettingsForSource('userSettings') as {
          enabledPlugins?: Record<string, boolean | string[]>
          pluginConfigs?: Record<string, { options?: Record<string, unknown> }>
        } | null)

  const enabledPlugins = currentSettings?.enabledPlugins ?? {}
  const pluginConfigs = currentSettings?.pluginConfigs ?? {}

  const nextEnabled: Record<string, boolean | string[] | undefined> = {
    ...enabledPlugins,
  }
  const nextConfigs: Record<
    string,
    { options?: Record<string, unknown> } | undefined
  > = {
    ...pluginConfigs,
  }

  let dirtyEnabled = false
  let dirtyConfigs = false

  for (const fromId of redirectEntries) {
    const targetId = resolvePluginRedirectTarget(fromId, redirects)
    if (!targetId) {
      skipped.push(fromId)
      continue
    }
    const hasEnabledEntry = Object.hasOwn(enabledPlugins, fromId)
    const oldConfig = pluginConfigs[fromId]
    if (!hasEnabledEntry && !oldConfig) {
      continue
    }

    const preservedEnabled = hasEnabledEntry
      ? enabledPlugins[fromId]
      : undefined
    if (hasEnabledEntry) {
      if (!Object.hasOwn(enabledPlugins, targetId)) {
        nextEnabled[targetId] = preservedEnabled
      }
      nextEnabled[fromId] = undefined
      dirtyEnabled = true
    }

    const nonSecretOptions = filterNonSecretPluginOptions(
      oldConfig?.options,
      opts?.sensitiveKeysByPlugin?.get(fromId),
    )
    const copiedKeys = Object.keys(nonSecretOptions)
    if (copiedKeys.length > 0) {
      const existingTargetOptions = nextConfigs[targetId]?.options ?? {}
      nextConfigs[targetId] = {
        ...nextConfigs[targetId],
        options: {
          ...nonSecretOptions,
          ...existingTargetOptions,
        },
      }
      dirtyConfigs = true
    }

    redirected.push({
      from: fromId,
      to: targetId,
      preservedEnabled,
      copiedNonSecretOptionKeys: copiedKeys,
    })
  }

  if (dirtyEnabled || dirtyConfigs) {
    const patch: {
      enabledPlugins?: Record<string, boolean | string[] | undefined>
      pluginConfigs?: Record<
        string,
        { options?: Record<string, unknown> } | undefined
      >
    } = {}
    if (dirtyEnabled) patch.enabledPlugins = nextEnabled
    if (dirtyConfigs) patch.pluginConfigs = nextConfigs

    if (opts?.writeUserSettings) {
      opts.writeUserSettings(patch)
    } else {
      updateSettingsForSource('userSettings', patch as never)
    }
  }

  return { redirected, skipped }
}

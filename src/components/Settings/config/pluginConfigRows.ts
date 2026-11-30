import { ConfigSettingRefusalError } from '../../../commands/config/configShorthand.js'
import type { LoadedPlugin } from '../../../types/plugin.js'
import { uniq } from '../../../utils/array.js'
import { sortConfigCatalog } from '../../../utils/configCatalog.js'
import { logForDebugging } from '../../../utils/debug.js'
import { errorMessage } from '../../../utils/errors.js'
import { re } from '../../../utils/plugins/escapeSafeText.js'
import { getLoadedFunctionHooksModules } from '../../../utils/plugins/functionHooksModules.js'
import {
  loadPluginConfigFromAllowedSources,
  pluginConfigIdAliases,
  type PluginConfigOptionValue,
} from '../../../utils/plugins/pluginConfigSources.js'
import {
  clearPluginOptionsCache,
  getPluginStorageId,
} from '../../../utils/plugins/pluginOptionsStorage.js'
import {
  getBootstrapSessionHost,
  HostSlot,
} from '../../../utils/sessionRoot.js'
import {
  getSettingsForSource,
  persistSettingsForSource,
} from '../../../utils/settings/settings.js'
import { jsonStringify } from '../../../utils/slowOperations.js'
import type { ConfigSettingChange, Setting } from './types.js'

const PLUGIN_CONFIG_POLICY_LOCK =
  "Set by your organization's managed settings (pluginConfigs)"
const PLUGIN_CONFIG_FLAG_LOCK =
  'Set by --settings for this session (pluginConfigs)'

type PluginUserConfigField = {
  type?: string
  title?: string
  description?: string
  sensitive?: boolean
  multiple?: boolean
  default?: PluginConfigOptionValue
  options?: unknown
  min?: number
  max?: number
}

type PluginConfigSettingsOpts = {
  storageV5?: unknown
  refusal?: string
  reloadPlugins?: () => Promise<void>
  onPersisted?: () => void
  onSaveResult?: (result: { error?: Error | null } | undefined) => void
}

export { pluginConfigIdAliases }

function pluginConfigOptionLockReason(
  pluginId: string,
  key: string,
): string | undefined {
  const aliases = pluginConfigIdAliases(pluginId)
  const setIn = (source: 'policySettings' | 'flagSettings'): boolean => {
    const configs = getSettingsForSource(source)?.pluginConfigs
    return aliases.some(id => configs?.[id]?.options?.[key] !== undefined)
  }
  if (setIn('policySettings')) return PLUGIN_CONFIG_POLICY_LOCK
  if (setIn('flagSettings')) return PLUGIN_CONFIG_FLAG_LOCK
  return undefined
}

const pluginConfigPersistInFlightByHost = new HostSlot<
  Map<string, PluginConfigOptionValue>
>(() => new Map())

function getPluginConfigPersistInFlight(): Map<
  string,
  PluginConfigOptionValue
> {
  return pluginConfigPersistInFlightByHost.of(getBootstrapSessionHost())
}

function samePluginConfigValue(a: unknown, b: unknown): boolean {
  return jsonStringify(a) === jsonStringify(b)
}

/**
 * Official 2.1.331 `Xo` + `Zo` (@335536980) — write one plugin option under
 * `userSettings.pluginConfigs`, invalidate caches, and reload plugins.
 */
export async function persistPluginConfigOption(
  plugin: LoadedPlugin,
  key: string,
  value: PluginConfigOptionValue,
  storageV5?: unknown,
  reloadPlugins?: () => Promise<void>,
): Promise<ConfigSettingChange | undefined> {
  const pluginConfigPersistInFlight = getPluginConfigPersistInFlight()
  const pluginId = getPluginStorageId(plugin)
  const next = Array.isArray(value) ? [...value] : value
  const inflightKey = `${pluginId}\0${key}`
  const previous = pluginConfigPersistInFlight.has(inflightKey)
    ? pluginConfigPersistInFlight.get(inflightKey)
    : getSettingsForSource('userSettings')?.pluginConfigs?.[pluginId]
        ?.options?.[key]
  if (samePluginConfigValue(previous, next)) return
  pluginConfigPersistInFlight.set(inflightKey, next)
  const result = await persistSettingsForSource(
    'userSettings',
    {
      pluginConfigs: {
        [pluginId]: {
          options: {
            [key]: next,
          },
        },
      },
    },
    undefined,
    storageV5,
  ).finally(() => {
    if (pluginConfigPersistInFlight.get(inflightKey) === next) {
      pluginConfigPersistInFlight.delete(inflightKey)
    }
  })
  if (result.error) return { error: result.error }
  clearPluginOptionsCache()
  // Official 2.1.331 `Zo(n, i)`: detect pluginStorageId mismatch or reload failure.
  const loadedMod = getLoadedFunctionHooksModules().find(
    m => m.name === plugin.name,
  )
  if (
    loadedMod !== undefined &&
    loadedMod.pluginStorageId !== undefined &&
    loadedMod.pluginStorageId !== pluginId
  ) {
    return { messageSuffix: ' · saved; /reload-plugins applies it' }
  }
  if (reloadPlugins) {
    try {
      await reloadPlugins()
    } catch (err) {
      logForDebugging(
        `/config ${plugin.name}.${key}: saved; ${errorMessage(err)}`,
      )
      return {
        messageSuffix:
          ' · saved, but the plugin did not reload; /reload-plugins applies it',
      }
    }
  }
  return
}

/** densable we — core catalog then IRn plugin rows, then gold `qi`. */
export function weConfigPluginRows(
  core: Setting[],
  plugins: readonly LoadedPlugin[],
  opts: PluginConfigSettingsOpts = {},
): Setting[] {
  return sortConfigCatalog([...core, ...pluginConfigSettings(plugins, opts)])
}

/**
 * Official 2.1.331 `XZr` (@335537750) — enabled plugins' non-sensitive,
 * non-multiple userConfig fields as /config rows. Label is userConfig.title
 * (agents-md.instructionFiles → "Project instructions"). Id is
 * `${pluginName}.${key}`, disambiguated with pluginId on name collision.
 * `onChange` returns the awaited `persistPluginConfigOption` promise so
 * shorthand (`-p` / headless) flushes to disk and propagates `{ error }` / reload suffix.
 */
export function pluginConfigSettings(
  plugins: readonly LoadedPlugin[],
  opts: PluginConfigSettingsOpts = {},
): Setting[] {
  const rows: Setting[] = []
  for (const plugin of plugins) {
    if (plugin.enabled === false) continue
    const userConfig = (plugin.manifest.userConfig ?? {}) as Record<
      string,
      PluginUserConfigField
    >
    const pluginId = getPluginStorageId(plugin)
    const safeName = re(plugin.name)
    const displayId = plugins.some(
      other =>
        other !== plugin &&
        other.enabled !== false &&
        re(other.name).toLowerCase() === safeName.toLowerCase(),
    )
      ? pluginId
      : plugin.name
    for (const [key, field] of Object.entries(userConfig)) {
      if (field.sensitive === true || field.multiple === true) continue
      const id = `${displayId}.${key}`
      const lockReason =
        pluginConfigOptionLockReason(pluginId, key) ?? opts.refusal
      const title = re(field.title ?? key)
      const description = re(field.description ?? '')
      const current =
        loadPluginConfigFromAllowedSources(pluginId).options?.[key] ??
        field.default
      const persist = async (
        next: PluginConfigOptionValue,
      ): Promise<ConfigSettingChange | undefined> => {
        if (lockReason !== undefined) {
          return { error: new ConfigSettingRefusalError(lockReason) }
        }
        const result = await persistPluginConfigOption(
          plugin,
          key,
          next,
          opts.storageV5,
          opts.reloadPlugins,
        )
        opts.onSaveResult?.(result)
        if (!result?.error) {
          opts.onPersisted?.()
        }
        return result
      }
      const base = {
        id,
        label: title,
        searchText: `${title} ${plugin.name} ${description}`,
        ...(lockReason !== undefined
          ? { lock: { reason: lockReason, source: 'managed' } }
          : {}),
      }
      if (field.type === 'boolean') {
        rows.push({
          ...base,
          value: current === true || current === 'true',
          type: 'boolean',
          provided: {
            plugin: safeName,
            pluginId,
            description,
            kind: 'boolean',
          },
          onChange(value: boolean) {
            return persist(value)
          },
        })
        continue
      }
      if (field.type === 'string' && Array.isArray(field.options)) {
        const options = uniq(
          field.options.map(option => re(String(option))),
        ).filter(option => option !== '')
        rows.push({
          ...base,
          value: current === undefined ? '' : String(current),
          options,
          type: 'enum',
          pickToCommit: true,
          provided: {
            plugin: safeName,
            pluginId,
            description,
            kind: 'choice',
          },
          onChange(value: string) {
            return persist(value)
          },
        })
        continue
      }
      const isNumber = field.type === 'number'
      rows.push({
        ...base,
        value: current === undefined ? '' : String(current),
        type: 'managedEnum',
        coerce: (raw: string) => {
          if (!isNumber) return raw
          const trimmed = raw.trim()
          const parsed = Number(trimmed)
          return trimmed !== '' &&
            Number.isFinite(parsed) &&
            (field.min === undefined || parsed >= field.min) &&
            (field.max === undefined || parsed <= field.max)
            ? String(parsed)
            : undefined
        },
        optionsHint: isNumber
          ? `It takes a number${field.min !== undefined || field.max !== undefined ? ` between ${field.min ?? '-∞'} and ${field.max ?? '∞'}` : ''}.`
          : undefined,
        provided: {
          plugin: safeName,
          pluginId,
          description,
          kind: isNumber ? 'number' : 'text',
        },
        onChange(value: string) {
          if (field.type === 'number') {
            const trimmed = value.trim()
            const parsed = Number(trimmed)
            if (
              trimmed !== '' &&
              Number.isFinite(parsed) &&
              (field.min === undefined || parsed >= field.min) &&
              (field.max === undefined || parsed <= field.max)
            ) {
              return persist(parsed)
            }
            return
          }
          return persist(value)
        },
      })
    }
  }
  return rows
}

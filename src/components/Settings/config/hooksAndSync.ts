import axios from 'axios'
import { ConfigSettingRefusalError } from '../../../commands/config/configShorthand.js'
import { getOauthConfig } from '../../../constants/oauth.js'
import type { Message } from '../../../types/message.js'
import {
  getClaudeAIOAuthTokens,
  isClaudeAISubscriber,
} from '../../../utils/auth.js'
import {
  getEffectiveGlobalConfig,
  type GlobalConfig,
  persistRemoteHomeSettingsMode,
} from '../../../utils/config.js'
import { errorMessage } from '../../../utils/errors.js'
import {
  getFastModeModel,
  isFastModeSupportedByModel,
} from '../../../utils/fastMode.js'
import {
  executePreModelSwitchHooks,
  type PreModelSwitchDecision,
} from '../../../utils/hooks.js'
import { logError } from '../../../utils/log.js'
import {
  getMainLoopModel,
  modelDisplayString,
} from '../../../utils/model/model.js'
import { re } from '../../../utils/plugins/escapeSafeText.js'
import {
  hasMatchingFunctionHook,
  runFunctionHookChain,
} from '../../../utils/plugins/functionHooksModules.js'
import { jsonStringify } from '../../../utils/slowOperations.js'
import { sanitizeConfigErrorMessage } from './formatters.js'
import {
  asConfigSettingChange,
  type ConfigDescribeOverride,
  type ConfigHookOrigin,
  type ConfigSettingChange,
  type FastModePreModelSwitchCheckResult,
  type RemoteHomeSettingsDialogResult,
  type SaveAutoUpdatesChannelHookResult,
  type Setting,
} from './types.js'

/**
 * Official 2.1.299 (#652): sync `/config` push notification toggles to the
 * account's `/api/claude_code/notification/preferences` endpoint, using the
 * newly chosen setting rather than reading stale state.
 */
export async function syncPushNotificationPreferences(
  overrides: {
    agentPushNotifEnabled?: boolean
    inputNeededNotifEnabled?: boolean
  } = {},
  patchFn: (
    url: string,
    body: unknown,
    opts: { headers: Record<string, string>; timeout: number },
  ) => Promise<unknown> = (url, body, opts) => axios.patch(url, body, opts),
  deps: {
    isSubscriber?: () => boolean
    getTokens?: () => { accessToken?: string } | null
    getConfig?: () => GlobalConfig
  } = {},
): Promise<void> {
  const isSubscriber = deps.isSubscriber ?? isClaudeAISubscriber
  const getTokens = deps.getTokens ?? getClaudeAIOAuthTokens
  const getConfig = deps.getConfig ?? getEffectiveGlobalConfig
  try {
    if (!isSubscriber()) return
    const tokens = getTokens()
    if (!tokens?.accessToken) return
    const config = getConfig()
    const agentPush =
      overrides.agentPushNotifEnabled ?? config.agentPushNotifEnabled
    const inputNeeded =
      overrides.inputNeededNotifEnabled ?? config.inputNeededNotifEnabled
    const featurePreference: Record<string, { enable_push: boolean }> = {}
    if (typeof agentPush === 'boolean') {
      featurePreference.bogosort = { enable_push: agentPush }
    }
    if (typeof inputNeeded === 'boolean') {
      featurePreference.code_requires_action = { enable_push: inputNeeded }
    }
    if (Object.keys(featurePreference).length === 0) return
    await patchFn(
      `${getOauthConfig().BASE_API_URL}/api/claude_code/notification/preferences`,
      { preferences: { feature_preference: featurePreference } },
      {
        headers: {
          Authorization: `Bearer ${tokens.accessToken}`,
          'Content-Type': 'application/json',
        },
        timeout: 10000,
      },
    )
  } catch (err) {
    logError(err instanceof Error ? err : new Error(String(err)))
  }
}

/**
 * Official 2.1.295 (#441): ask plugin `config.set` hooks before persisting
 * `autoUpdatesChannel` changes in `/config`.
 */
export async function saveAutoUpdatesChannelWithConfigSetHook(
  nextChannel: 'latest' | 'stable',
  previousChannel: 'latest' | 'stable' | 'rc',
  applyPersist: (finalChannel: 'latest' | 'stable') => void,
  signal?: AbortSignal,
): Promise<SaveAutoUpdatesChannelHookResult> {
  let saved: 'latest' | 'stable' | undefined
  try {
    const res = await runFunctionHookChain(
      'config.set',
      {
        key: 'autoUpdatesChannel',
        value: nextChannel,
        previous: previousChannel,
        origin: { kind: 'composer' },
      },
      async arg => {
        const finalChannel =
          arg?.value === 'latest' || arg?.value === 'stable'
            ? (arg.value as 'latest' | 'stable')
            : nextChannel
        saved = finalChannel
        applyPersist(finalChannel)
        return { value: finalChannel }
      },
      undefined,
      undefined,
      signal ? { signal } : undefined,
    )
    if (saved !== undefined) {
      return { kind: 'saved', saved }
    }
    const deny =
      res &&
      typeof res === 'object' &&
      'deny' in res &&
      typeof (res as { deny?: unknown }).deny === 'string'
        ? (res as { deny: string }).deny
        : undefined
    return { kind: 'refused', reason: deny }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { kind: 'refused', reason: message }
  }
}

/**
 * Official 2.1.331 `XWe` — returns the target model that enabling fast mode
 * needs to promote to, or `undefined` when the current model already supports
 * fast mode.
 */
function getFastModePromotionTarget(
  currentModel: string | null,
): string | undefined {
  if (isFastModeSupportedByModel(currentModel)) {
    return undefined
  }
  return getFastModeModel()
}

/**
 * Official 2.1.331 `@31326445` — when enabling fast mode in `/config` requires
 * promoting to a fast-mode-capable model, run `PreModelSwitch` hooks before
 * committing, reject `block`/`ask` decisions, and guard against stale model
 * changes while hooks execute.
 */
export async function runFastModePreModelSwitchCheck(opts: {
  readCurrentModel: () => string | null
  messages: Message[]
  isStale?: () => boolean
  runHooks?: (
    req: {
      fromModel: string
      toModel: string
      requestedModel: string
      source: 'command'
    },
    messages: Message[],
  ) => Promise<PreModelSwitchDecision>
  getPromotionTarget?: (currentModel: string | null) => string | undefined
}): Promise<FastModePreModelSwitchCheckResult> {
  const resolveTarget = opts.getPromotionTarget ?? getFastModePromotionTarget
  const initialModel = opts.readCurrentModel()
  const targetModel = resolveTarget(initialModel)
  if (targetModel === undefined) {
    if (opts.isStale?.()) return { allowed: false, stale: true }
    return { allowed: true, targetModel: undefined, messageSuffix: '' }
  }
  const fromModel = initialModel ?? getMainLoopModel()
  const runHooks = opts.runHooks ?? executePreModelSwitchHooks
  const hookResult = await runHooks(
    {
      fromModel,
      toModel: targetModel,
      requestedModel: targetModel,
      source: 'command',
    },
    opts.messages,
  )
  if (opts.isStale?.()) {
    return { allowed: false, stale: true }
  }
  if (hookResult.decision !== 'proceed') {
    const rawReason =
      hookResult.decision === 'ask'
        ? `${hookResult.reason ?? 'confirmation required'} (run /model to switch, then enable fast mode)`
        : hookResult.reason
    const parts = [rawReason, ...hookResult.messages]
      .filter(
        (part): part is string =>
          typeof part === 'string' && part.trim() !== '',
      )
      .map(sanitizeConfigErrorMessage)
    const message =
      parts.length > 0
        ? `Couldn't switch to ${modelDisplayString(targetModel)}: ${parts.join(' · ')}`
        : 'model switch blocked by a PreModelSwitch hook'
    return {
      allowed: false,
      error: new ConfigSettingRefusalError(message),
    }
  }
  const afterModel = opts.readCurrentModel()
  const afterTarget = resolveTarget(afterModel)
  if (
    afterTarget !== undefined &&
    (afterTarget !== targetModel || afterModel !== initialModel)
  ) {
    return {
      allowed: false,
      error: new ConfigSettingRefusalError(
        "Couldn't turn on fast mode: the model changed while PreModelSwitch hooks ran; try again",
      ),
    }
  }
  const safeMessages = hookResult.messages
    .map(sanitizeConfigErrorMessage)
    .filter(Boolean)
  return {
    allowed: true,
    targetModel: afterTarget,
    messageSuffix:
      safeMessages.length > 0 ? ` · ${safeMessages.join(' · ')}` : '',
  }
}

export async function enableRemoteHomeSettingsFromConfigPanel(
  choice: 'forward' | 'keep_local' | 'not_now' = 'forward',
  storageV5?: unknown,
): Promise<RemoteHomeSettingsDialogResult> {
  if (choice === 'not_now') {
    return 'not_now'
  }
  try {
    const result = await persistRemoteHomeSettingsMode(choice, storageV5)
    switch (result) {
      case 'refused':
        return 'not_saved'
      case 'not_stored':
        return 'not_stored'
      case 'unconfirmed':
      case 'written':
        return choice
    }
  } catch (err) {
    logError(err)
    return 'not_saved'
  }
}

function buildConfigHookRowDescriptor(setting: Setting): {
  key: string
  label: string
  description?: string
  kind: 'boolean' | 'choice' | 'number' | 'text'
  value: boolean | string | number
  options?: string[]
  provider: { kind: 'core' } | { kind: 'plugin'; pluginId: string }
  isLocked: boolean
} {
  const label =
    typeof setting.label === 'string'
      ? setting.label
      : 'searchText' in setting
        ? setting.searchText
        : setting.id
  const provided = setting.provided
  const kind: 'boolean' | 'choice' | 'number' | 'text' =
    setting.type === 'boolean'
      ? 'boolean'
      : (provided?.kind ??
        (setting.type === 'enum'
          ? 'choice'
          : setting.coerce !== undefined
            ? 'text'
            : setting.options !== undefined
              ? 'choice'
              : 'text'))
  const options = setting.type === 'boolean' ? undefined : setting.options
  const numericVal =
    kind === 'number' && typeof setting.value === 'string'
      ? Number(setting.value)
      : Number.NaN
  const value: boolean | string | number =
    typeof setting.value === 'string' &&
    setting.value.trim() !== '' &&
    Number.isFinite(numericVal)
      ? numericVal
      : setting.value
  return {
    key: setting.id,
    label,
    ...(provided !== undefined ? { description: provided.description } : {}),
    kind,
    value,
    ...(kind === 'choice' && options !== undefined ? { options } : {}),
    provider:
      provided === undefined
        ? { kind: 'core' }
        : { kind: 'plugin', pluginId: provided.pluginId },
    isLocked: setting.lock !== undefined,
  }
}

function coerceConfigHookNextValue(
  setting: Setting,
  rawValue: unknown,
): boolean | string | undefined {
  if (setting.type === 'boolean') {
    return typeof rawValue === 'boolean' ? rawValue : undefined
  }
  if (typeof rawValue === 'number') return String(rawValue)
  return typeof rawValue === 'string' ? rawValue : undefined
}

/**
 * Official 2.1.331 `UZo` / `Le` (@335541500): wrap a `/config` row's `onChange`
 * through plugin `config.set` hooks when any `config.set` hook is registered.
 */
export function wrapSettingWithConfigSetHook<T extends Setting>(
  setting: T,
  origin: ConfigHookOrigin = { kind: 'composer' },
): T {
  if (!hasMatchingFunctionHook('config.set')) {
    return setting
  }
  const baseOnChange = setting.onChange as (value: boolean | string) => unknown
  return {
    ...setting,
    onChange(nextValue: boolean | string) {
      if (!hasMatchingFunctionHook('config.set')) {
        return baseOnChange(nextValue)
      }
      const rowDesc = buildConfigHookRowDescriptor(setting)
      const hookValue =
        rowDesc.kind === 'number' && typeof nextValue === 'string'
          ? Number(nextValue)
          : nextValue
      let writeOutcome: ConfigSettingChange | undefined
      let writeErrored = false
      let writeRan = false
      return runFunctionHookChain(
        'config.set',
        {
          key: rowDesc.key,
          value: hookValue,
          previous: rowDesc.value,
          provider: rowDesc.provider,
          origin,
        },
        async arg => {
          const candidate =
            arg && typeof arg === 'object' && 'value' in arg
              ? (arg as { value?: unknown }).value
              : hookValue
          const coerced = coerceConfigHookNextValue(setting, candidate)
          if (coerced === undefined) {
            return {
              deny: `${rowDesc.label}: a ${rowDesc.kind} setting can't take that value`,
            }
          }
          let finalValue: boolean | string | undefined = coerced
          if (
            jsonStringify(candidate) !== jsonStringify(hookValue) &&
            typeof coerced === 'string'
          ) {
            const coerceFn =
              setting.type === 'managedEnum' ? setting.coerce : undefined
            if (
              rowDesc.kind === 'choice' &&
              coerceFn === undefined &&
              !(rowDesc.options ?? []).includes(coerced)
            ) {
              finalValue = undefined
            } else if (coerceFn !== undefined) {
              finalValue = coerceFn(coerced)
            }
          }
          if (finalValue === undefined) {
            const hint =
              setting.type === 'managedEnum' && setting.optionsHint
                ? ` ${setting.optionsHint}`
                : ''
            return {
              deny: `${rowDesc.label} doesn't accept "${re(String(candidate))}".${hint}`,
            }
          }
          writeRan = true
          const rawRes = await baseOnChange(finalValue)
          writeOutcome = asConfigSettingChange(rawRes)
          writeErrored =
            writeOutcome?.error !== undefined && writeOutcome.error !== null
          if (writeErrored) {
            return {
              deny: `${writeOutcome!.error!.message}${writeOutcome?.messageSuffix ?? ''}`,
            }
          }
          return { value: finalValue }
        },
      )
        .then(res => {
          if (writeErrored) {
            return writeOutcome
          }
          const deny =
            res &&
            typeof res === 'object' &&
            'deny' in res &&
            typeof (res as { deny?: unknown }).deny === 'string'
              ? (res as { deny: string }).deny
              : undefined
          if (deny !== undefined) {
            return { error: new ConfigSettingRefusalError(re(deny)) }
          }
          if (!writeRan) {
            return {
              error: new ConfigSettingRefusalError(
                "a plugin's hook answered without writing",
              ),
            }
          }
          return writeOutcome
        })
        .catch(err => ({
          error: new ConfigSettingRefusalError(
            `config.set failed: ${sanitizeConfigErrorMessage(errorMessage(err))}`,
          ),
        }))
    },
  }
}

/**
 * Official 2.1.331 `_ci` / `kcs` (@335544400): run plugin `config.describe`
 * hooks to hide or relabel `/config` rows when hooks are registered.
 */
export async function describeConfigRowsWithHooks(
  settings: readonly Setting[],
): Promise<Map<string, ConfigDescribeOverride>> {
  const overrides = new Map<string, ConfigDescribeOverride>()
  if (!hasMatchingFunctionHook('config.describe')) {
    return overrides
  }
  await Promise.all(
    settings.map(async setting => {
      const rowDesc = buildConfigHookRowDescriptor(setting)
      if (!hasMatchingFunctionHook('config.describe', { key: rowDesc.key })) {
        return
      }
      try {
        const res = await runFunctionHookChain(
          'config.describe',
          {
            key: rowDesc.key,
            label: rowDesc.label,
            description: rowDesc.description,
            isHidden: false,
            provider: rowDesc.provider,
          },
          async arg => arg,
        )
        if (res && typeof res === 'object') {
          const rec = res as { isHidden?: unknown; label?: unknown }
          if (rec.isHidden === true) {
            overrides.set(setting.id, { label: rowDesc.label, hidden: true })
          } else if (
            typeof rec.label === 'string' &&
            rec.label !== rowDesc.label
          ) {
            overrides.set(setting.id, { label: re(rec.label), hidden: false })
          }
        }
      } catch {
        // Ignore faulty describe hook for this row
      }
    }),
  )
  return overrides
}

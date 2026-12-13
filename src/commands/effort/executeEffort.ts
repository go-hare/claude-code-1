import { getIsInteractive } from '../../bootstrap/state.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import {
  clampEffortForModel,
  type EffortLevel,
  type EffortValue,
  effortModelClearPatch,
  effortModelSettingsPatch,
  getEffortEnvOverride,
  getEffortValueDescription,
  getLockedEffortLevel,
  getOrgDefaultEffort,
  getOrgOverrideStartupEffort,
  getSupportedEffortLevels,
  getUltracodeEffortForModel,
  isEffortLevel,
  isUltracodeModeActive,
  isUltracodeOfferable,
  resolveAppliedEffort,
  toPersistableEffort,
  unpinAllEffortLaunchPins,
} from '../../utils/effort.js'
import { clampEffortToOrgLimit } from '../../utils/model/effortCatalog.js'
import { updateSettingsForSource } from '../../utils/settings/settings.js'

/** densable `Oit` */
export const ULTRACODE_DESCRIPTION = 'dynamic workflows on every task'

export type EffortCommandResult = {
  message: string
  effortUpdate?: {
    value?: EffortValue | undefined
    /** densable: session ultracode orchestration flag */
    ultracode?: boolean
  }
}

export function validEffortArgsForModel(model: string): string {
  const levels = getSupportedEffortLevels(model)
  const base =
    levels.length > 0 ? levels.join(', ') : 'low, medium, high, xhigh, max'
  const ultra = isUltracodeOfferable(model) ? ', ultracode [on|off]' : ''
  return `${base}, auto${ultra}`
}

function getLockedEffortRejection(model: string): EffortCommandResult | null {
  // Official 2.1.340 (#124): Managed `lockedEffortLevel` prevents changing effort
  // (including `/effort ultracode`).
  const lockedLevel = getLockedEffortLevel(model || undefined)
  if (lockedLevel === null) {
    return null
  }
  const effectiveLocked =
    model.length > 0
      ? (resolveAppliedEffort(model, lockedLevel) ?? lockedLevel)
      : lockedLevel
  return {
    message: `Effort level is locked to ${effectiveLocked} by your organization's managed settings (lockedEffortLevel).`,
  }
}

function setEffortValue(
  effortValue: EffortValue,
  opts?: {
    ultracode?: boolean
    interactive?: boolean
    persistAsDefault?: boolean
    model?: string
    unpin?: boolean
    orgClampedFrom?: EffortLevel
  },
): EffortCommandResult {
  const interactive = opts?.interactive ?? getIsInteractive()
  const persistAsDefault = opts?.persistAsDefault ?? true
  const model = opts?.model ?? ''
  const ultracode = opts?.ultracode === true

  const lockedRejection = getLockedEffortRejection(model)
  if (lockedRejection) {
    return lockedRejection
  }
  const shouldUnpin = opts?.unpin ?? interactive

  const persistable =
    ultracode || !interactive || persistAsDefault === false
      ? undefined
      : toPersistableEffort(effortValue)
  if (persistable !== undefined) {
    const patch =
      model.length > 0
        ? effortModelSettingsPatch(model, persistable)
        : { effortLevel: persistable }
    const result = updateSettingsForSource('userSettings', patch)
    if (result.error) {
      return {
        message: `Failed to set effort level: ${result.error.message}`,
      }
    }
  }

  if (shouldUnpin) {
    unpinAllEffortLaunchPins()
  }

  logEvent('tengu_effort_command', {
    effort: (ultracode
      ? 'ultracode'
      : effortValue) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  const envOverride = getEffortEnvOverride()
  if (envOverride !== undefined && envOverride !== effortValue) {
    const envRaw = process.env.CLAUDE_CODE_EFFORT_LEVEL
    if (ultracode || persistable === undefined) {
      return {
        message: ultracode
          ? `CLAUDE_CODE_EFFORT_LEVEL=${envRaw} overrides effort this session — clear it and ultracode takes over`
          : `Not applied: CLAUDE_CODE_EFFORT_LEVEL=${envRaw} overrides effort this session, and ${effortValue} is session-only (nothing saved)`,
        effortUpdate: {
          value: effortValue,
          ...(ultracode ? { ultracode: true } : {}),
        },
      }
    }
    return {
      message: `CLAUDE_CODE_EFFORT_LEVEL=${envRaw} overrides this session — clear it and ${effortValue} takes over`,
      effortUpdate: { value: effortValue },
    }
  }

  if (ultracode) {
    return {
      message: `Ultracode on (this session only): effort stays ${effortValue}`,
      effortUpdate: { value: effortValue, ultracode: true },
    }
  }

  const description = getEffortValueDescription(effortValue)
  const orgStartupLevel =
    persistable !== undefined && model
      ? getOrgOverrideStartupEffort(model)
      : null
  const suffix =
    persistable !== undefined
      ? orgStartupLevel !== null
        ? ` (saved, though your organization starts new sessions on ${model} at ${orgStartupLevel} effort)`
        : ' (saved as your default for new sessions)'
      : ' (this session only)'
  if (
    opts?.orgClampedFrom !== undefined &&
    opts.orgClampedFrom !== effortValue &&
    typeof effortValue === 'string'
  ) {
    return {
      message: `Effort '${opts.orgClampedFrom}' exceeds the cap for ${model} set by your settings or organization; set to '${effortValue}' instead${suffix}: ${description}`,
      effortUpdate: { value: effortValue },
    }
  }
  return {
    message: `Set effort level to ${effortValue}${suffix}: ${description}`,
    effortUpdate: { value: effortValue },
  }
}

/**
 * densable 2.1.289 D(true, ...): session flag only — does not force wire
 * effort to catalog top / xhigh and does NOT release launch pins or touch
 * sessionEffort (kAe leaves sessionEffort untouched when ultracode !== undefined).
 */
export function setUltracodeEffort(
  model: string,
  _interactive: boolean = getIsInteractive(),
  currentEffort?: EffortValue,
): EffortCommandResult {
  const lockedRejection = getLockedEffortRejection(model)
  if (lockedRejection) {
    return lockedRejection
  }
  if (!isUltracodeOfferable(model)) {
    const wire = getUltracodeEffortForModel(model)
    if (wire === undefined) {
      return {
        message: `Ultracode isn't available on ${model || 'this model'}. Valid options are: ${validEffortArgsForModel(model)}`,
      }
    }
    return {
      message: `Ultracode needs dynamic workflows enabled (see /config). Valid options are: ${validEffortArgsForModel(model)}`,
    }
  }

  logEvent('tengu_effort_command', {
    effort:
      'ultracode' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  const envOverride = getEffortEnvOverride()
  const effectiveEnv = envOverride === null ? undefined : envOverride
  const stayed =
    effectiveEnv ??
    currentEffort ??
    resolveAppliedEffort(model, currentEffort) ??
    'auto'

  return {
    message: `Ultracode on (this session only): ${ULTRACODE_DESCRIPTION}. Effort stays ${stayed}.`,
    effortUpdate: { ultracode: true },
  }
}

/** densable 2.1.289 D(false, ...) — clear flag only; effort and pins unchanged. */
export function clearUltracodeFlag(
  currentEffort: EffortValue | undefined,
  model = '',
): EffortCommandResult {
  logEvent('tengu_effort_command', {
    effort:
      'ultracode_off' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  const envOverride = getEffortEnvOverride()
  const effectiveEnv = envOverride === null ? undefined : envOverride
  const stayed =
    effectiveEnv ??
    currentEffort ??
    (model ? (resolveAppliedEffort(model, currentEffort) ?? 'auto') : 'auto')
  return {
    message: `Ultracode off. Effort stays ${stayed}.`,
    effortUpdate: { ultracode: false },
  }
}

/** densable 2.1.289 `hPt` — current effort + org default note + ultracode suffix. */
export function showCurrentEffort(
  appStateEffort: EffortValue | undefined,
  model: string,
  ultracodeFlag?: boolean,
): EffortCommandResult {
  const ultracodeSuffix = isUltracodeModeActive(
    model,
    appStateEffort,
    ultracodeFlag,
  )
    ? ' · Ultracode on'
    : ''
  const envOverride = getEffortEnvOverride()
  const effectiveValue =
    envOverride === null ? undefined : (envOverride ?? appStateEffort)
  if (effectiveValue === undefined) {
    const level = resolveAppliedEffort(model, appStateEffort)
    if (level === undefined) {
      return { message: `Effort level: auto${ultracodeSuffix}` }
    }
    const orgNote =
      getOrgDefaultEffort(model) !== null && getEffortEnvOverride() !== null
        ? ', set by your organization'
        : ''
    return {
      message: `Effort level: auto (currently ${level}${orgNote})${ultracodeSuffix}`,
    }
  }
  const description = getEffortValueDescription(effectiveValue)
  return {
    message: `Current effort level: ${effectiveValue} (${description})${ultracodeSuffix}`,
  }
}

function unsetEffortLevel(
  interactive: boolean = getIsInteractive(),
  model = '',
): EffortCommandResult {
  const lockedRejection = getLockedEffortRejection(model)
  if (lockedRejection) {
    return lockedRejection
  }
  if (interactive) {
    unpinAllEffortLaunchPins()
    const patch =
      model.length > 0
        ? effortModelClearPatch(model)
        : { effortLevel: undefined }
    const result = updateSettingsForSource('userSettings', patch)
    if (result.error) {
      return {
        message: `Failed to set effort level: ${result.error.message}`,
      }
    }
  }
  logEvent('tengu_effort_command', {
    effort:
      'auto' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  const envOverride = getEffortEnvOverride()
  if (envOverride !== undefined && envOverride !== null) {
    const envRaw = process.env.CLAUDE_CODE_EFFORT_LEVEL
    const prefix = interactive
      ? 'Cleared effort from settings, but'
      : 'Effort set to auto for this session, but'
    return {
      message: `${prefix} CLAUDE_CODE_EFFORT_LEVEL=${envRaw} still controls this session`,
      effortUpdate: { value: undefined },
    }
  }
  return {
    message: interactive
      ? 'Effort level set to auto'
      : 'Effort level set to auto (this session only)',
    effortUpdate: { value: undefined },
  }
}

function parseUltracodeSubcommand(normalized: string): boolean | undefined {
  const [head, sub, ...rest] = normalized.split(/\s+/)
  if (head !== 'ultracode' || rest.length > 0) return undefined
  if (sub === undefined || sub === 'on') return true
  return sub === 'off' ? false : undefined
}

export type ParsedEffortCommand =
  | { kind: 'auto' }
  | { kind: 'ultracode'; enabled: boolean }
  | { kind: 'level'; level: EffortLevel; orgClampedFrom?: EffortLevel }
  | { kind: 'invalid'; message: string }

/**
 * Official 2.1.328 (chunk@319736883.js @1032600): pure parser/validator for
 * `/effort <arg>` with zero side effects (no settings write, no pin unpin, no
 * telemetry) so cache-miss confirmation can run before committing anything.
 */
export function parseEffortCommand(
  args: string,
  model = '',
): ParsedEffortCommand {
  const normalized = args.toLowerCase().trim()
  if (normalized === 'auto' || normalized === 'unset') {
    return { kind: 'auto' }
  }

  const ultracodeSub = parseUltracodeSubcommand(normalized)
  if (ultracodeSub !== undefined) {
    if (ultracodeSub && !isUltracodeOfferable(model)) {
      const wire = getUltracodeEffortForModel(model)
      if (wire === undefined) {
        return {
          kind: 'invalid',
          message: `Ultracode isn't available on ${model || 'this model'}. Valid options are: ${validEffortArgsForModel(model)}`,
        }
      }
      return {
        kind: 'invalid',
        message: `Ultracode needs dynamic workflows enabled (see /config). Valid options are: ${validEffortArgsForModel(model)}`,
      }
    }
    return { kind: 'ultracode', enabled: ultracodeSub }
  }

  if (!isEffortLevel(normalized)) {
    return {
      kind: 'invalid',
      message: `Invalid argument: ${args}. Valid options are: ${validEffortArgsForModel(model)}`,
    }
  }

  let level: EffortLevel = normalized
  let orgClampedFrom: EffortLevel | undefined
  if (model) {
    const afterOrg = clampEffortToOrgLimit(level, model)
    if (afterOrg !== level) {
      orgClampedFrom = level
    }
    const clamped = clampEffortForModel(afterOrg, model)
    if (typeof clamped === 'string') {
      level = clamped
    }
  }

  return { kind: 'level', level, orgClampedFrom }
}

export function commitParsedEffort(
  parsed: ParsedEffortCommand,
  opts: {
    model?: string
    interactive?: boolean
    persistAsDefault?: boolean
    currentEffort?: EffortValue
  } = {},
): EffortCommandResult {
  const model = opts.model ?? ''
  const interactive = opts.interactive ?? getIsInteractive()
  const persistAsDefault = opts.persistAsDefault ?? true

  switch (parsed.kind) {
    case 'invalid':
      return { message: parsed.message }
    case 'auto':
      return unsetEffortLevel(interactive, model)
    case 'ultracode':
      return parsed.enabled
        ? setUltracodeEffort(model, interactive, opts.currentEffort)
        : clearUltracodeFlag(opts.currentEffort, model)
    case 'level':
      return setEffortValue(parsed.level, {
        interactive,
        model,
        orgClampedFrom: parsed.orgClampedFrom,
        persistAsDefault,
      })
  }
}

/**
 * densable T / kAe — /effort + 2.1.289 ultracode [on|off].
 */
export function executeEffort(
  args: string,
  model = '',
  interactive: boolean = getIsInteractive(),
  persistAsDefault = true,
  currentEffort?: EffortValue,
): EffortCommandResult {
  const parsed = parseEffortCommand(args, model)
  return commitParsedEffort(parsed, {
    model,
    interactive,
    persistAsDefault,
    currentEffort,
  })
}

import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import { getEssentialTrafficOnlyReason } from '../privacyLevel.js'
import { getEnabledSettingSources } from '../settings/constants.js'
import * as settingsModule from '../settings/settings.js'
import { getGlobalConfig } from './storage.js'

export function isAutoUpdaterDisabled(): boolean {
  return getAutoUpdaterDisabledReason() !== null
}

function isAutoupdateEnvDisabledEntry([key, val]: [string, unknown]): boolean {
  if (typeof val !== 'string') {
    return false
  }
  switch (key.toUpperCase()) {
    case 'DISABLE_AUTOUPDATER':
    case 'DISABLE_UPDATES':
      return isEnvTruthy(val)
    case 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC':
      return val !== ''
    default:
      return false
  }
}

/**
 * Official 2.1.328 `findSkipReasonUnderHostPin` (`@309764788`):
 * When the IDE host pins Claude Code's binary version by setting both
 * `DISABLE_AUTOUPDATER=1` and `CLAUDE_CODE_AUTOUPDATER_DISABLED_BY_HOST=1`,
 * plugin autoupdate still runs unless user/managed settings or config explicitly
 * disable updates (or settings cannot be trusted/read).
 */
function findSkipReasonUnderHostPin(
  configEnv: Record<string, string> | undefined,
): string | null {
  try {
    const { getSettingsForSource, getSettingsWithErrors } = settingsModule
    const sources = getEnabledSettingSources()
    if (!sources.includes('userSettings')) {
      return 'user settings not read'
    }
    if (
      getSettingsWithErrors().errors.some(
        err =>
          err.severity !== 'warning' || err.path === 'env' || err.path === '',
      )
    ) {
      return 'settings not readable'
    }
    const envMaps = [
      configEnv,
      ...sources.map(source => getSettingsForSource(source)?.env),
    ]
    const disabledInSettings = envMaps.some(envObj =>
      Object.entries(envObj ?? {}).some(isAutoupdateEnvDisabledEntry),
    )
    return disabledInSettings ? 'turned off in settings' : null
  } catch {
    return 'settings not readable'
  }
}

/**
 * Returns true if plugin autoupdate should be skipped.
 * Matches official 2.1.328 `uMe` (`@286481500`):
 * - `FORCE_AUTOUPDATE_PLUGINS` always allows plugin autoupdate.
 * - When `CLAUDE_CODE_AUTOUPDATER_DISABLED_BY_HOST` is set, IDE-hosted sessions
 *   still auto-update plugins unless `DISABLE_UPDATES`, non-essential traffic,
 *   `config.autoUpdates === false`, or user/managed settings env disabled updates.
 */
export function shouldSkipPluginAutoupdate(): boolean {
  if (isEnvTruthy(process.env.FORCE_AUTOUPDATE_PLUGINS)) {
    return false
  }
  if (!isEnvTruthy(process.env.CLAUDE_CODE_AUTOUPDATER_DISABLED_BY_HOST)) {
    return isAutoUpdaterDisabled()
  }
  if (getAutoUpdaterDisabledReasonInternal(false) !== null) {
    return true
  }
  const reason = findSkipReasonUnderHostPin(getGlobalConfig().env)
  if (reason !== null) {
    logForDebugging(`Plugin autoupdate: off under the host's pin (${reason})`)
  }
  return reason !== null
}

export type AutoUpdaterDisabledReason =
  | { type: 'development' }
  | { type: 'env'; envVar: string }
  | { type: 'config' }

export function formatAutoUpdaterDisabledReason(
  reason: AutoUpdaterDisabledReason,
): string {
  switch (reason.type) {
    case 'development':
      return 'development build'
    case 'env':
      return `set by env: ${reason.envVar}`
    case 'config':
      return 'config'
  }
}

function getAutoUpdaterDisabledReasonInternal(
  checkDisableAutoUpdaterEnv: boolean,
): AutoUpdaterDisabledReason | null {
  if (isEnvTruthy(process.env.DISABLE_UPDATES)) {
    return { type: 'env', envVar: 'DISABLE_UPDATES' }
  }
  if (process.env.NODE_ENV === 'development') {
    return { type: 'development' }
  }
  // Opt-out only (align densable). Fork used to require ENABLE_AUTOUPDATER=1,
  // which hid the REPL update banner for every npm install of @go-hare/claude-code.
  // DISABLE_AUTOUPDATER=1 or config.autoUpdates=false still hard-off.
  if (checkDisableAutoUpdaterEnv) {
    return { type: 'env', envVar: 'DISABLE_AUTOUPDATER' }
  }
  const essentialTrafficEnvVar = getEssentialTrafficOnlyReason()
  if (essentialTrafficEnvVar) {
    return { type: 'env', envVar: essentialTrafficEnvVar }
  }
  const config = getGlobalConfig()
  if (
    config.autoUpdates === false &&
    (config.installMethod !== 'native' ||
      config.autoUpdatesProtectedForNative !== true)
  ) {
    return { type: 'config' }
  }
  return null
}

export function getAutoUpdaterDisabledReason(): AutoUpdaterDisabledReason | null {
  return getAutoUpdaterDisabledReasonInternal(
    isEnvTruthy(process.env.DISABLE_AUTOUPDATER),
  )
}

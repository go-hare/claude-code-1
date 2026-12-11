// Auto mode state functions — lives in its own module so callers can
// conditionally require() it on feature('TRANSCRIPT_CLASSIFIER').
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'

export type AutoModeState = {
  active: boolean
  flagCli: boolean
  circuitBroken: boolean
  fromFallback: boolean
  /** Official 2.1.326 #297 (`HLn`/`xOi`): startup defaulted to auto while awaiting server-managed settings. */
  autoDefaultAwaitsServedSettings: boolean
}

export function createAutoModeState(): AutoModeState {
  return {
    active: false,
    flagCli: false,
    circuitBroken: false,
    fromFallback: false,
    autoDefaultAwaitsServedSettings: false,
  }
}

// Official 2.1.331 [W-068]: per-host AutoModeState slot.
const autoModeStateByHost = new HostSlot<{ state: AutoModeState }>(() => ({
  state: createAutoModeState(),
}))

function getAutoModeState(): AutoModeState {
  return autoModeStateByHost.of(getBootstrapSessionHost()).state
}

export function setAutoModeActive(active: boolean): void {
  getAutoModeState().active = active
}

export function isAutoModeActive(): boolean {
  return getAutoModeState().active
}

export function setAutoModeFlagCli(passed: boolean): void {
  getAutoModeState().flagCli = passed
}

export function getAutoModeFlagCli(): boolean {
  return getAutoModeState().flagCli
}

export function setAutoModeCircuitBroken(broken: boolean): void {
  getAutoModeState().circuitBroken = broken
}

export function isAutoModeCircuitBroken(): boolean {
  return getAutoModeState().circuitBroken
}

/**
 * Official 2.1.196+: true when auto was selected as a silent fallback
 * (no explicit CLI/settings mode) rather than user intent. Resume and
 * setAutoModeFlagCli treat this differently from explicit auto.
 */
export function setAutoModeFromFallback(fromFallback: boolean): void {
  getAutoModeState().fromFallback = fromFallback
}

export function isAutoModeFromFallback(): boolean {
  return getAutoModeState().fromFallback
}

/** Official 2.1.326 #297 (`HLn`): record whether startup auto default awaits served policy settings. */
export function setAutoDefaultAwaitsServedSettings(awaits: boolean): void {
  getAutoModeState().autoDefaultAwaitsServedSettings = awaits
}

/** Official 2.1.326 #297 (`xOi`): true while startup auto default awaits served policy settings. */
export function isAutoDefaultAwaitsServedSettings(): boolean {
  return getAutoModeState().autoDefaultAwaitsServedSettings
}

export function _setGlobalAutoModeStateForTesting(state: AutoModeState): void {
  autoModeStateByHost.of(getBootstrapSessionHost()).state = state
}

export function _resetForTesting(): void {
  autoModeStateByHost.of(getBootstrapSessionHost()).state =
    createAutoModeState()
  retiredClassifierSideCallsLoggedByHost.of(getBootstrapSessionHost()).logged =
    false
}

/**
 * Official 2.1.341 (#252): System prompt instruction appended when auto mode
 * is active so Claude only stops programs it started itself.
 */
export const AUTO_MODE_STOP_OWN_PROGRAMS_INSTRUCTION =
  'Stop only the programs that you started, by their task or process id, unless the user asks you to stop another.'

export function getAutoModeStopProgramsInstruction(): string | undefined {
  return isAutoModeActive()
    ? AUTO_MODE_STOP_OWN_PROGRAMS_INSTRUCTION
    : undefined
}

/**
 * Official 2.1.339 (#7): One-time session latch & warning when a PreToolUse /
 * PermissionRequest hook edits `updatedInput` under auto mode on direct
 * Anthropic (`firstParty`) or `gateway` sessions, explaining what changes once
 * auto mode's built-in client-side safety check retires.
 */
const retiredClassifierSideCallsLoggedByHost = new HostSlot<{
  logged: boolean
}>(() => ({ logged: false }))

export const AUTO_MODE_HOOK_UPDATED_INPUT_RETIREMENT_WARNING =
  "A hook edited a tool's input in auto mode. Once auto mode's built-in safety check ends, hook-edited tool inputs will require approval when the server-side safety check cannot re-check the edited call."

export const AUTO_MODE_NO_CHECK_IN_SESSION_REASON =
  "auto mode's safety check does not run for this session"

export function maybeWarnHookUpdatedInputUnderAutoMode(opts: {
  mode: string
  provider: string
  hasUpdatedInput: boolean
}): string | null {
  if (opts.mode !== 'auto' || !opts.hasUpdatedInput) return null
  const isDirectOrGateway =
    opts.provider === 'firstParty' ||
    opts.provider === 'gateway' ||
    opts.provider === 'anthropicAws' ||
    opts.provider === 'anthropicGoogleCloud'
  if (!isDirectOrGateway) return null
  const slot = retiredClassifierSideCallsLoggedByHost.of(
    getBootstrapSessionHost(),
  )
  if (slot.logged) return null
  slot.logged = true
  return AUTO_MODE_HOOK_UPDATED_INPUT_RETIREMENT_WARNING
}

/**
 * Official 2.1.341 (#245): When entering auto mode in a running session, check
 * managed settings (and optional live refresh callback) for
 * `disableAutoMode: "disable"` so turning auto mode off for an org applies to
 * running sessions soon after they next enter auto mode.
 */
export async function checkManagedDisableAutoModeOnEntry(opts?: {
  refreshManagedSettings?: () => Promise<void>
  readPolicyDisableAutoMode?: () => string | undefined
}): Promise<{ disabled: boolean; reason?: string }> {
  if (opts?.refreshManagedSettings) {
    try {
      await opts.refreshManagedSettings()
    } catch {
      // keep existing policy check if background refresh fails
    }
  }
  let disableVal = opts?.readPolicyDisableAutoMode?.()
  if (disableVal === undefined) {
    try {
      const { getSettingsForSource } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../settings/settings.js') as typeof import('../settings/settings.js')
      const policy = getSettingsForSource('policySettings')
      const rawDisable =
        policy?.disableAutoMode ?? policy?.permissions?.disableAutoMode
      disableVal = typeof rawDisable === 'string' ? rawDisable : undefined
    } catch {
      disableVal = undefined
    }
  }
  if (disableVal === 'disable') {
    setAutoModeActive(false)
    return {
      disabled: true,
      reason:
        'Auto mode has been disabled by your organization managed settings.',
    }
  }
  return { disabled: false }
}

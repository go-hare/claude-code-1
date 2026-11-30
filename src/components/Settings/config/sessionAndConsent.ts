import { readFileSync } from 'fs'
import { mkdir, writeFile } from 'fs/promises'
import { hostname } from 'os'
import { dirname, join } from 'path'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../../services/analytics/index.js'
import { isPolicyAllowed } from '../../../services/policyLimits/index.js'
import { isClaudeAISubscriber } from '../../../utils/auth.js'
import {
  getCurrentProjectConfig,
  getGlobalConfig,
} from '../../../utils/config.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from '../../../utils/envUtils.js'
import {
  getBootstrapSession,
  RootSessionSlot,
} from '../../../utils/sessionRoot.js'
import {
  isSettingSourceEnabled,
  SETTING_SOURCES,
  type SettingSource,
} from '../../../utils/settings/constants.js'
import { getSettingsForSource } from '../../../utils/settings/settings.js'
import { isCrossSessionInboxConfigRowVisible } from './overrideNotices.js'
import type { AlwaysDeliverBinding, UnattendedServingChoice } from './types.js'

const UNATTENDED_SERVING_CONSENT_VERSION = 1
const UNATTENDED_SERVING_CONSENT_TERMS =
  'unattended-serving:v1:auto-arm-classifier'

function normalizeUnattendedHostname(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/(\.(local|lan|home|localdomain))+$/, '')
}

function getUnattendedServingConsentPath(): string {
  return join(
    getClaudeConfigHomeDir(),
    'state',
    'unattended-serving-consent.json',
  )
}

function getUnattendedServingForbidSource(): 'managed' | 'user' | undefined {
  if (
    getSettingsForSource('policySettings')?.remoteTools
      ?.allowUnattendedServing === false
  ) {
    return 'managed'
  }
  if (
    getSettingsForSource('userSettings')?.remoteTools
      ?.allowUnattendedServing === false
  ) {
    return 'user'
  }
  return undefined
}

export function getUnattendedServingForbidReason(): string | undefined {
  const source = getUnattendedServingForbidSource()
  if (source === 'managed') {
    return "Turned off by your organization's settings (remoteTools.allowUnattendedServing)"
  }
  if (source === 'user') {
    return 'Turned off in your user settings (remoteTools.allowUnattendedServing: false in ~/.claude/settings.json) — remove it there to re-enable'
  }
  return undefined
}

export function readUnattendedServingConsent(): {
  choice: UnattendedServingChoice
  unreadable: boolean
  staleYes: boolean
} {
  try {
    const raw = readFileSync(getUnattendedServingConsentPath(), 'utf8')
    const parsed = JSON.parse(raw) as {
      version?: unknown
      choice?: unknown
      terms?: unknown
      hostname?: unknown
    }
    if (
      parsed.version !== UNATTENDED_SERVING_CONSENT_VERSION ||
      (parsed.choice !== 'accepted' && parsed.choice !== 'declined') ||
      typeof parsed.terms !== 'string' ||
      typeof parsed.hostname !== 'string'
    ) {
      return { choice: 'unset', unreadable: true, staleYes: false }
    }
    const valid =
      parsed.choice === 'declined' ||
      (normalizeUnattendedHostname(parsed.hostname) ===
        normalizeUnattendedHostname(hostname()) &&
        parsed.terms === UNATTENDED_SERVING_CONSENT_TERMS)
    return {
      choice: valid ? parsed.choice : 'unset',
      unreadable: false,
      staleYes: !valid && parsed.choice === 'accepted',
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') {
      return { choice: 'unset', unreadable: false, staleYes: false }
    }
    return { choice: 'unset', unreadable: true, staleYes: false }
  }
}

export async function persistUnattendedServingConsent(
  choice: 'accepted' | 'declined',
): Promise<'saved' | 'forbidden' | 'not_saved'> {
  if (
    choice === 'accepted' &&
    getUnattendedServingForbidSource() !== undefined
  ) {
    return 'forbidden'
  }
  try {
    const filePath = getUnattendedServingConsentPath()
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
    const payload = {
      version: UNATTENDED_SERVING_CONSENT_VERSION,
      choice,
      terms: UNATTENDED_SERVING_CONSENT_TERMS,
      decidedAt: new Date().toISOString(),
      hostname: normalizeUnattendedHostname(hostname()),
    }
    await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: 0o600,
    })
    logEvent('tengu_served_unattended_consent', {
      action:
        choice as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      surface:
        'cli' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return 'saved'
  } catch {
    return 'not_saved'
  }
}

type ConfigSessionState = {
  sessionAlwaysDeliverState:
    | { scope: 'mine' | 'anyone'; madeIn: 'bypass' | 'prompting' }
    | undefined
  orgMemoryReadRowSeen: boolean
  orgMemoryWritesRowSeen: boolean
}

const configStateBySession = new RootSessionSlot<ConfigSessionState>(() => ({
  sessionAlwaysDeliverState: undefined,
  orgMemoryReadRowSeen: false,
  orgMemoryWritesRowSeen: false,
}))

export function getConfigSessionState(): ConfigSessionState {
  return configStateBySession.of(getBootstrapSession())
}

export function getAlwaysDeliverInSessionState():
  | { scope: 'mine' | 'anyone'; madeIn: 'bypass' | 'prompting' }
  | undefined {
  return getConfigSessionState().sessionAlwaysDeliverState
}

export function setAlwaysDeliverInSessionState(
  next:
    | { scope: 'mine' | 'anyone'; madeIn: 'bypass' | 'prompting' }
    | undefined,
): void {
  getConfigSessionState().sessionAlwaysDeliverState = next
}

export function getRemoteMessageReceiptsWithSource():
  | { value: 'on' | 'always' | 'off'; source: SettingSource }
  | undefined {
  for (let i = SETTING_SOURCES.length - 1; i >= 0; i--) {
    const source = SETTING_SOURCES[i]!
    if (!isSettingSourceEnabled(source)) continue
    const val = getSettingsForSource(source)?.remoteMessageReceipts
    if (val === undefined) continue
    if (source === 'flagSettings' && val !== 'off') continue
    return { value: val, source }
  }
  return undefined
}

export function getOrgMemoryAccountKey(): string | null {
  const acct = getGlobalConfig().oauthAccount
  if (!acct?.accountUuid || !acct.organizationUuid) return null
  return `${acct.accountUuid}/${acct.organizationUuid}`
}

export function isOrgMemorySyncOpen(): boolean {
  if (isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_ORG_MEMORY)) return false
  if (!getFeatureValue_CACHED_MAY_BE_STALE('tengu_haze_glass', false))
    return false
  if (process.env.CLAUDE_MEMORY_STORES?.trim()) return false
  if (!isClaudeAISubscriber()) return false
  return isPolicyAllowed('allow_memory_sync')
}

export function isOrgMemoryWritesEligible(): boolean {
  return getOrgMemoryAccountKey() !== null && isOrgMemorySyncOpen()
}

export function isOrgMemoryWritesActive(): boolean {
  const proj = getCurrentProjectConfig()
  const key = getOrgMemoryAccountKey()
  return (
    proj.orgMemoryWrites === true &&
    proj.orgMemoryWritesAccount !== undefined &&
    proj.orgMemoryWritesAccount === key
  )
}

export function resetConfigRowSeenFlagsForTesting(): void {
  const state = getConfigSessionState()
  state.orgMemoryReadRowSeen = false
  state.orgMemoryWritesRowSeen = false
  state.sessionAlwaysDeliverState = undefined
}

export function buildAlwaysDeliverBinding(
  currentToolPermMode: string,
): AlwaysDeliverBinding | undefined {
  const currentSessionClass: 'bypass' | 'prompting' =
    currentToolPermMode === 'bypassPermissions' ? 'bypass' : 'prompting'
  const storedAlwaysDeliver = getAlwaysDeliverInSessionState()
  if (
    !isCrossSessionInboxConfigRowVisible() ||
    !getFeatureValue_CACHED_MAY_BE_STALE('tengu_crystalline_phoenix', true) ||
    getSettingsForSource('policySettings')?.crossSessionInbound !== undefined
  ) {
    return undefined
  }
  return {
    current:
      storedAlwaysDeliver?.madeIn === 'prompting' &&
      currentSessionClass === 'bypass'
        ? 'paused'
        : storedAlwaysDeliver?.scope,
    sessionClass: currentSessionClass,
    set: setAlwaysDeliverInSessionState,
  }
}

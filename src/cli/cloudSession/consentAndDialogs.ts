import { hostname } from 'os'
import { getRemoteHomeSettingsMode } from '../../utils/config.js'
import { getBootstrapSessionHost } from '../../utils/sessionHost.js'
import { isHostedServeDialogsEnabled } from '../violinWood.js'
import {
  type PermissionMode,
  PERMISSION_MODES,
} from '../../types/permissions.js'
import { CLOUD_ATTACH_SYNC_CONSENT_COPY } from '../leftoverCloudCopy.js'

/** densable `SXn` @202346113 — strip `cloud_session` key. */
export function stripCloudSessionKey<T extends Record<string, unknown>>(
  event: T,
): Omit<T, 'cloud_session'> | T {
  if (!Object.hasOwn(event, 'cloud_session')) return event
  const { cloud_session: _n, ...s } = event
  return s
}

/** densable `bXn` @202348264 — drop `[ede_diagnostic]` result.errors. */
export function stripEdeDiagnosticErrors<T extends { type?: string }>(
  event: T,
): T {
  if (event.type !== 'result' || !('errors' in event)) return event
  const n = (event as { errors?: unknown }).errors
  if (!Array.isArray(n)) return event
  const s = n.filter(
    r => !(typeof r === 'string' && r.startsWith('[ede_diagnostic]')),
  )
  return s.length === n.length ? event : { ...event, errors: s }
}

/** gold `f_n` @202311992 — hosted serve dialogs = wood ∧ chinrest. */
export async function hostedServeDialogsGateOn(): Promise<boolean> {
  return isHostedServeDialogsEnabled()
}

export type HeadlessCloudDialogs = {
  kinds: Set<string>
  request: (
    kind: {
      kind: string
      result?: readonly string[]
      default?: string
    },
    payload: unknown,
    opts?: { signal?: AbortSignal },
  ) => Promise<{ answer: string; answered: boolean }>
}

/** gold `Bo` keys — defined here so host args can name them without a qqr engine. */
export type HeadlessCloudArgvPolicyReason =
  | 'bypass'
  | 'attach_restriction'
  | 'tool_restriction'
  | 'deny_rule_unclosed'
  | 'sdk_mcp'
  | 'unsupported'

export type HeadlessCloudHostArgs = {
  inputPrompt: string | AsyncIterable<string>
  effectiveReplayUserMessages?: boolean
  effectiveIncludePartialMessages?: boolean
  effectiveModel?: string
  tools?: ReadonlyArray<{ name: string }>
  sessionNameArg?: string
  permissionModeCli?: string
  systemPrompt?: string
  appendSystemPrompt?: string
  appendSubagentSystemPrompt?: string
  poolOnBranch?: string | null
  poolRef?: string | null
  remote?: string | null
  storageV5?: unknown
  credentials?: unknown
  forwardHomeSettings?: boolean
  homeSettingsConsent?: 'forward' | null
  /** gold `host.dialogs` — headless CLI has none unless a host injects. */
  dialogs?: HeadlessCloudDialogs
  /**
   * gold `b_n` qqr reject reason. Default undefined skips Bo — no argv engine.
   */
  argvPolicyReject?: HeadlessCloudArgvPolicyReason
  argvPolicyMessage?: string
}

/** densable `QUe.kind` @202330210 */
export const CLOUD_SYNC_CONSENT_KIND = 'cloud_sync_consent'

/** densable `QUe.result` @202330206 — HeadlessCloudDialogs wrap. */
export const CLOUD_SYNC_CONSENT_RESULTS = [
  'sync',
  'device_tools',
  'not_now',
] as const

/** densable `QUe.default` @202330206 */
export const CLOUD_SYNC_CONSENT_DEFAULT = 'not_now' as const

/** densable unattended dialog kind @72162272 */
export const UNATTENDED_SERVING_CONSENT_KIND = 'unattended_serving_consent'

const HOME_SETTINGS_MODES = ['forward', 'keep_local'] as const

/**
 * densable `H0e` / `pQt` @185879805 — stored remoteHomeSettingsMode.
 */
export function storedHomeSettingsConsent(
  mode: unknown = getBootstrapSessionHost().launchOptions.homeSettingsHostConsent() ??
    getRemoteHomeSettingsMode(),
): 'forward' | 'keep_local' | undefined {
  return HOME_SETTINGS_MODES.includes(
    mode as (typeof HOME_SETTINGS_MODES)[number],
  )
    ? (mode as 'forward' | 'keep_local')
    : undefined
}

/**
 * densable `nPe` @191773177 — CLI permission mode, drop bypass/bubble.
 */
export function parseHeadlessCloudPermissionMode(
  raw?: string,
): PermissionMode | undefined {
  if (!raw) return
  const parsed =
    raw === 'manual'
      ? 'default'
      : (PERMISSION_MODES as readonly string[]).includes(raw)
        ? (raw as PermissionMode)
        : 'default'
  if (parsed === 'bubble' || parsed === 'bypassPermissions') return
  return parsed
}

/** gold `VL` @175991767 — commander `--permission-mode` default is `"manual"`. */
export const HEADLESS_CLOUD_PERMISSION_MODE_CLI_DEFAULT = 'manual'

/**
 * densable `g_n` @202415477 — attach opening `set_permission_mode`.
 * serveOnly → []. `nPe` undefined or (`default` ∧ argv !== `"manual"`) → [].
 */
export function openingPermissionModeRequests(
  permissionModeCli: string | undefined,
  { serveOnly }: { serveOnly: boolean },
): Array<{
  request: { subtype: 'set_permission_mode'; mode: PermissionMode }
  required: boolean
  describe: string
}> {
  if (serveOnly) return []
  const s = parseHeadlessCloudPermissionMode(permissionModeCli)
  if (
    s === undefined ||
    (s === 'default' &&
      permissionModeCli !== HEADLESS_CLOUD_PERMISSION_MODE_CLI_DEFAULT)
  ) {
    return []
  }
  return [
    {
      request: { subtype: 'set_permission_mode', mode: s },
      required: s === 'plan' || s === 'dontAsk',
      describe: `--permission-mode ${s}`,
    },
  ]
}

/** densable `GQe` @191132797 */
export function replayCloudUserMessage(
  sessionId: string,
  uuid: string,
  content: unknown,
): {
  type: 'user'
  uuid: string
  session_id: string
  isReplay: true
  parent_tool_use_id: null
  message: { role: 'user'; content: unknown }
} {
  return {
    type: 'user',
    uuid,
    session_id: sessionId,
    isReplay: true,
    parent_tool_use_id: null,
    message: { role: 'user', content },
  }
}

/** densable `M_e` @175681559 */
export function cloudPlatformLabel(
  platform: NodeJS.Platform = process.platform,
): string {
  switch (platform) {
    case 'darwin':
      return 'macOS'
    case 'win32':
      return 'Windows'
    case 'linux':
      return 'Linux'
    default:
      return platform
  }
}

/** densable `pWe` @196065422 — device display name. */
export function cloudDeviceDisplayName(
  host = hostname(),
  platform: NodeJS.Platform = process.platform,
): string {
  return `Claude Code on ${host} · ${cloudPlatformLabel(platform)}`
}

/** densable `ys` @202330520 — `_jt` folder cap. */
const DIR_SYNC_CONSENT_FOLDER_CAP = 1024

/** densable `X` @179761900 — Fnn max initial events when bound. */
export const BOUND_CREATE_MAX_EVENTS = 16

/** densable `Fe` @202330527 */
export function isDirSyncConsentFolder(folder: string): boolean {
  // biome-ignore lint/suspicious/noMisleadingCharacterClass: gold Fe @202330527
  const stripped = folder.replace(/[\u200C\u200D\uFE0E\uFE0F]/gu, '')
  return (
    folder.length > 0 &&
    folder.length <= DIR_SYNC_CONSENT_FOLDER_CAP &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u.test(
      stripped,
    )
  )
}

export const CLOUD_SYNC_CONSENT_COPY = {
  title: 'Sync this project directory to the cloud?',
  body: 'Allow Claude Code to sync files from this project directory into cloud sessions, so Claude can work on them in the cloud.',
  detail:
    "Secrets, credentials, and gitignored files are never synced and all synced files are encrypted at rest. Whichever you choose, files Claude reads and command output from this computer become part of the cloud session: anyone you share the session with and, on Team or Enterprise plans, your organization's admins can see them.",
} as const

/**
 * densable `_jt` @202330701 — dir-sync consent copy. Invalid folder → null.
 * leftover `CLOUD_ATTACH_SYNC_CONSENT_COPY` is re-exported from leftoverCloudCopy.
 */
export function dirSyncConsentCopy(opts: {
  folder: string
  launchFolder?: string
  upload?: { fileCount?: number; totalBytes?: number }
  copy?: 'create' | 'attach'
}): {
  folder: string
  launchFolder?: string
  title: string
  body: string
  detail: string
  fileCount?: number
  totalBytes?: number
} | null {
  const r = opts.copy ?? 'create'
  if (
    !isDirSyncConsentFolder(opts.folder) ||
    (opts.launchFolder !== undefined &&
      opts.launchFolder !== opts.folder &&
      !isDirSyncConsentFolder(opts.launchFolder))
  ) {
    return null
  }
  const copy =
    r === 'attach' ? CLOUD_ATTACH_SYNC_CONSENT_COPY : CLOUD_SYNC_CONSENT_COPY
  return {
    folder: opts.folder,
    ...(opts.launchFolder !== opts.folder &&
      opts.launchFolder !== undefined && { launchFolder: opts.launchFolder }),
    title: copy.title,
    body: copy.body,
    detail: copy.detail,
    ...(opts.upload?.fileCount !== undefined && {
      fileCount: opts.upload.fileCount,
    }),
    ...(opts.upload?.totalBytes !== undefined && {
      totalBytes: opts.upload.totalBytes,
    }),
  }
}

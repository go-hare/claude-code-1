import { getOauthAccountInfo } from 'src/utils/auth.js'
import { homedir } from 'os'
import { getOriginalCwd } from 'src/bootstrap/state.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { errorMessage } from 'src/utils/errors.js'
import { getBootstrapSessionHost } from '../../utils/sessionHost.js'
import { trustedDeviceTokenForBind as d5oTrustedDeviceTokenForBind } from '../../bridge/trustedDevice.js'
import {
  fetchSession,
  sendEventToRemoteSession,
} from 'src/utils/teleport/api.js'
import { cloudSessionViewUrl } from './cliOptions.js'

export type HeadlessCloudPrintResult =
  | { kind: 'sent'; sessionId: string; url: string }
  | { kind: 'error'; message: string; json?: Record<string, unknown> }

/**
 * gold print-attach BODY @192081124: `--cloud <session_id>` + `--print` POSTs
 * a user event via `QFe` / `sendEventToRemoteSession`.
 */
export async function runHeadlessCloudPrintAttach(opts: {
  sessionId: string
  prompt: string | null
  outputFormat?: string
}): Promise<HeadlessCloudPrintResult> {
  if (opts.outputFormat === 'stream-json') {
    return {
      kind: 'error',
      message:
        'Error: --cloud <session_id> does not support --output-format stream-json',
    }
  }
  const prompt =
    typeof opts.prompt === 'string' && opts.prompt.trim() !== ''
      ? opts.prompt
      : null
  if (prompt === null) {
    return {
      kind: 'error',
      message:
        'Error: non-interactive --cloud <session_id> requires a prompt (positional or stdin).',
    }
  }
  let archivedReason: string | null = null
  try {
    const session = await fetchSession(opts.sessionId)
    if (session.session_status === 'archived') {
      archivedReason = `cloud session ${opts.sessionId} is archived and cannot accept new messages`
    }
  } catch (error) {
    archivedReason = errorMessage(error)
  }
  const sent =
    archivedReason !== null
      ? { ok: false as const, reason: archivedReason }
      : await sendEventToRemoteSession(opts.sessionId, prompt)
  if (!sent.ok) {
    const message = `Error: failed to send message to cloud session ${opts.sessionId}: ${sent.reason}`
    return {
      kind: 'error',
      message,
      json: {
        ok: false,
        session_id: opts.sessionId,
        error: sent.reason,
      },
    }
  }
  const url = cloudSessionViewUrl(opts.sessionId)
  return {
    kind: 'sent',
    sessionId: opts.sessionId,
    url,
  }
}

export function formatHeadlessCloudPrintSuccess(result: {
  sessionId: string
  url: string
}): string {
  return `Sent to cloud session.\nSession ID: ${result.sessionId}\nView: ${result.url}\n`
}

export function formatCreatedCloudSession(opts: {
  id: string
  title: string
  includeSessionId?: boolean
}): string {
  const lines = [`Created cloud session: ${opts.title}`]
  if (opts.includeSessionId) lines.push(`Session ID: ${opts.id}`)
  lines.push(`View: ${cloudSessionViewUrl(opts.id)}`)
  lines.push(`Resume with: claude --teleport ${opts.id}`)
  return `${lines.join('\n')}\n`
}

export const CLOUD_ATTACH_DISABLED_ERROR =
  'Error: Attaching to an existing cloud session is not enabled for your account.'

export const CLOUD_REQUIRES_DESCRIPTION_ERROR =
  'Error: --cloud requires a description.\nUsage: claude --cloud "your task description"'

export const ENVIRONMENT_PIPED_STDIN_ERROR =
  'Error: --environment with --cloud <description> cannot also take piped stdin. Pass the task as the description, or drop --cloud.'

/** densable `Xqr` @191774059 */
export function cloudBindUnavailableError(reason: string): string {
  return `Error: a cloud session started from here could not be bound to this machine: ${reason}. Nothing was created.`
}

/**
 * densable `xJ(e,o)` @191826591 — branch_mode for tengu_remote_create_session.
 */
export function cloudBranchMode(
  onBranch?: string | null,
  ref?: string | null,
): 'on_branch' | 'ref' | 'default' {
  return onBranch ? 'on_branch' : ref ? 'ref' : 'default'
}

/**
 * densable `xo` @202415355 — Jwt wrap used by zo bindPreflight.
 */
export async function xoBindPreflight(): Promise<string | undefined> {
  return bindPreflight()
}

/**
 * densable `qt` fields + zo CCR extras @202423559.
 * zo create: `allowBundle:!0, seedDirSync:!0, staysAttached:!0`.
 * (bare `wXn`/`qt` staysAttached:!1 is not this EVo path.)
 */
export function headlessCloudTeleportPayload(
  args: {
    poolOnBranch?: string | null
    poolRef?: string | null
    sessionNameArg?: string
    appendSystemPrompt?: string
    customSystemPrompt?: string
    appendSubagentSystemPrompt?: string
    forwardHomeSettings?: boolean
    homeSettingsConsent?: 'forward' | null
  },
  currentBranch?: string,
): {
  initialMessage: null
  source: 'remote'
  branchName: string | undefined
  branchFromHead: boolean
  title: string | undefined
  reuseOutcomeBranch: string | undefined
  explicitRef: string | undefined
  allowBundle: true
  staysAttached: true
  seedDirSync: true
  appendSystemPrompt: string | undefined
  customSystemPrompt: string | undefined
  appendSubagentSystemPrompt: string | undefined
  forwardHomeSettings: boolean | undefined
  homeSettingsConsent: 'forward' | undefined
} {
  const n = args.poolOnBranch ?? args.poolRef ?? undefined
  return {
    initialMessage: null,
    source: 'remote',
    branchName: (n ?? currentBranch) || undefined,
    branchFromHead: n === undefined,
    title: args.sessionNameArg || undefined,
    reuseOutcomeBranch: args.poolOnBranch ?? undefined,
    explicitRef: n,
    allowBundle: true,
    staysAttached: true,
    seedDirSync: true,
    appendSystemPrompt: args.appendSystemPrompt,
    customSystemPrompt: args.customSystemPrompt,
    appendSubagentSystemPrompt: args.appendSubagentSystemPrompt,
    forwardHomeSettings: args.forwardHomeSettings,
    homeSettingsConsent: args.homeSettingsConsent ?? undefined,
  }
}

/**
 * densable `Uar` @196066295.
 */
export function resolveBindAccount(opts: {
  storedAccountUuid?: string
  hostAccountUuid?: string
}):
  | { status: 'missing' }
  | { status: 'mismatch' }
  | { status: 'resolved'; accountUuid: string; source: 'stored' | 'env' } {
  const stored = opts.storedAccountUuid
  const host = opts.hostAccountUuid
  if (!host) {
    return stored
      ? { status: 'resolved', accountUuid: stored, source: 'stored' }
      : { status: 'missing' }
  }
  if (!stored) {
    return { status: 'resolved', accountUuid: host, source: 'env' }
  }
  return stored.trim().toLowerCase() === host.toLowerCase()
    ? { status: 'resolved', accountUuid: stored, source: 'env' }
    : { status: 'mismatch' }
}

/**
 * densable `Jwt` @196071635 / `xo` @202415355.
 * After Uar resolve (stored / env / match), always `hasDeviceProof??K`.
 */
export async function bindPreflight(): Promise<string | undefined> {
  if (getOriginalCwd() === homedir()) return 'launched_from_home'
  let egress = true
  try {
    egress = !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_EGRESS)
  } catch {
    egress = false
  }
  if (!egress) return 'egress'
  const stored = getOauthAccountInfo()?.accountUuid
  const host = process.env.CLAUDE_CODE_ACCOUNT_UUID
  const uar = resolveBindAccount({
    storedAccountUuid: stored,
    hostAccountUuid: host,
  })
  if (uar.status === 'missing') return 'account'
  if (uar.status === 'mismatch') return 'account_mismatch'
  const proof = await trustedDeviceTokenForBind()
  if (!proof.ok) return 'no_device_proof'
  return undefined
}

/**
 * densable `K` @196071485 — `(await trustedDeviceTokenForBind(void 0)).ok`.
 * Real enroll is `d5o` @180891821 on `src/bridge/trustedDevice.ts`.
 */
export async function trustedDeviceTokenForBind(
  _storageV5?: unknown,
): Promise<{ ok: boolean; error?: string }> {
  void _storageV5
  return d5oTrustedDeviceTokenForBind(undefined)
}

export const NON_INTERACTIVE_ENVIRONMENT_PROMPT_ERROR =
  'Error: non-interactive --environment requires a prompt (positional or stdin). Run from a TTY for an interactive cloud session.'

export function applyMayForwardHomeSettings(yr: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceMayForwardHomeSettings(yr)
}

export function applyHomeSettingsHostConsent(_r: 'forward' | null): void {
  getBootstrapSessionHost().launchOptions.replaceHomeSettingsHostConsent(_r)
}

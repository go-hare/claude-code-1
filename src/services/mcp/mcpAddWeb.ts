/**
 * Official 2.1.335 (#1, `chunk-ebt0ws25.js@35314–44000+`):
 * `claude mcp add --web <name> <url>` — add a claude.ai connector from the terminal.
 */
import * as readline from 'node:readline'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import {
  getFeatureValue_CACHED_MAY_BE_STALE,
  refreshGrowthBookFeatures,
} from '../analytics/growthbook.js'
import {
  buildDirectoryConnectorHandoffUrl,
  clearClaudeAIMcpConfigsCache,
  fetchClaudeAIMcpConfigsIfEligible,
  getClaudeAiConnectorListStatus,
  lookupClaudeAiConnectorDirectory,
} from './claudeai.js'
import {
  isMcpServerAllowedByPolicy,
  shouldAllowManagedMcpServersOnly,
} from './config.js'
import { getOauthAccountInfo, getSubscriptionType } from '../../utils/auth.js'
import {
  isHeadlessBrowserEnvironment,
  openBrowser,
} from '../../utils/browser.js'
import { isEnvTruthy } from '../../utils/envUtils.js'

export const MCP_ADD_WEB_FLAG = 'tengu_twinkling_aurora'
export const MCP_ADD_WEB_FEATURE_TIMEOUT_MS = 3000
export const MCP_ADD_WEB_POLL_INTERVAL_MS = 15_000
export const MCP_ADD_WEB_MAX_WAIT_MS = 10 * 60_000
export const MCP_ADD_WEB_MAX_URL_LENGTH = 2048
export const MCP_ADD_WEB_MAX_NAME_LENGTH = 128

const CLAUDE_AI_CONNECTORS_URL = 'https://claude.ai/customize/connectors'

const ORG_MANAGED_INELIGIBLE_REASONS = new Set([
  'organization_connects',
  'needs_no_sign_in',
  'org_managed_no_auth',
])

const TURNED_OFF_INELIGIBLE_REASONS = new Set([
  'turned_off_here',
  'disabled',
  'disabled_by_user',
  'disabled_by_org',
])

export const MCP_ADD_WEB_LOCAL_ADDRESS_ERROR =
  "claude.ai connectors connect from Anthropic's servers, which can't reach a local, private or IPv6 address like this one. To add it to your local config, remove --web and use --transport http."

/** Gold `it` regex for secret-like query parameter keys. */
export const SECRET_QUERY_PARAM_RE =
  /(^|[_.[])([a-z]*token|[a-z]*secret|[a-z]*(api|app|client|shared|subscription)_?key|key|key_?id|auth_?key|passw(or)?d|pw|pwd|pswd|pass(_?(code|phrase))?|auth|authorization|bearer|(o?auth|access|otp|verification)_?code|sig|signature|cred|creds|credentials?|(php)?sess(ion)?(_?id)?|sid|jwt|otp|ticket|hmac|pat)\d*(\[\d*\]|\])*$|^code$/i

const HIDDEN_OR_CONTROL_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check for ASCII/C1 control and invisible characters
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/

const SECRET_IN_PATH_RE =
  /(?:sk-ant-[a-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/

export function stripHiddenChars(value: string): string {
  return value.replace(new RegExp(HIDDEN_OR_CONTROL_RE.source, 'g'), '')
}

function extractRawHost(rawUrl: string): string {
  return (rawUrl.split(/[/?#\\]/)[2] ?? '').split('@').at(-1) ?? ''
}

function isTeamOrEnterprisePlan(): boolean {
  const sub = getSubscriptionType()
  if (sub === 'team' || sub === 'enterprise') return true
  const orgType = (
    getOauthAccountInfo() as { organizationType?: string } | undefined
  )?.organizationType
  return orgType === 'team' || orgType === 'enterprise'
}

export function formatSecretInUrlError(): string {
  return `That address looks like it has a secret, such as a key or token, in its path or query. Nothing was opened, because the --web link would put the address in your browser history. Remove the secret and try again, or ${isTeamOrEnterprisePlan() ? 'look for the connector' : 'add the connector yourself'} at ${CLAUDE_AI_CONNECTORS_URL}.`
}

function isPrivateOrLocalIpv4(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  const nums = parts.map(p => (/^\d+$/.test(p) ? Number(p) : Number.NaN))
  if (nums.some(n => Number.isNaN(n) || n < 0 || n > 255)) return false
  const [a, b] = nums as [number, number, number, number]
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  )
}

/**
 * Official `De(url)`: returns true when the URL targets a local, private,
 * `.localhost` / `.local`, or IPv6 host that Anthropic's servers cannot reach.
 */
export function isLocalPrivateOrIpv6Url(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '')
  if (parsed.hostname.startsWith('[') || host.includes(':')) return true
  if (/(^|\.)(localhost|local)$/.test(host)) return true
  if (isPrivateOrLocalIpv4(host)) return true
  return false
}

export function hasSecretInUrl(rawUrl: string, parsed: URL): boolean {
  if (SECRET_IN_PATH_RE.test(rawUrl)) return true
  for (const key of parsed.searchParams.keys()) {
    const normalized = key
      .replace(/([a-z\d]|[A-Z](?=[A-Z][a-z]))([A-Z])/g, '$1_$2')
      .replaceAll('-', '_')
    if (SECRET_QUERY_PARAM_RE.test(normalized)) {
      return true
    }
  }
  return false
}

function hasPathDotSegments(rawUrl: string): boolean {
  return /(?:^|\/)\.\.?(?:\/|\?|#|$)/.test(
    rawUrl.replace(/^https?:\/\/[^/?#]*/i, ''),
  )
}

/**
 * Official 2.1.335 (#1, `chunk-4emvr1d8.js@622712` `s0a`):
 * Build the custom connector add modal URL:
 * `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=...&connectorUrl=...`
 */
export function buildCustomConnectorAddUrl(name: string, url: string): string {
  const params = new URLSearchParams({
    modal: 'add-custom-connector',
    connectorName: name,
    connectorUrl: url,
  })
  return `${CLAUDE_AI_CONNECTORS_URL}?${params}`
}

/**
 * Official 2.1.335 (#1, `chunk-4emvr1d8.js@622619` `r0a`):
 * Re-export directory handoff URL builder (`?needed=<slug_or_id>&return=terminal`).
 */
export function buildDirectoryConnectorAddUrl(slugOrId: string): string {
  return buildDirectoryConnectorHandoffUrl(slugOrId)
}

export type McpAddWebValidationResult =
  | { ok: true; parsedUrl: URL }
  | { ok: false; reason: string; message: string }

/**
 * Pure validation core for `claude mcp add --web <name> <url>`.
 * Mirrors official `chunk-ebt0ws25.js` (`Xt`) validation order and copy verbatim.
 */
export function validateMcpAddWebInputs(params: {
  name: string
  url: string
  unsupportedOptions?: readonly string[]
  featureEnabled?: boolean
  featureDisabledReason?: string
}): McpAddWebValidationResult {
  const featureEnabled = params.featureEnabled ?? isMcpAddWebEnabled()

  if (!featureEnabled) {
    const lead = params.featureDisabledReason ?? "--web isn't available yet."
    return {
      ok: false,
      reason: 'feature_disabled',
      message: `${lead} To add the server to your local config, remove --web and use --transport http for an https address.`,
    }
  }

  const unsupported = params.unsupportedOptions ?? []
  if (unsupported.length > 0) {
    return {
      ok: false,
      reason: 'unsupported_option',
      message: `--web takes only a name and an https address, so it can't be used with ${unsupported.join(', ')}. To add it to your local config instead, remove --web and use --transport http for an https address, or set other options up on claude.ai after adding it.`,
    }
  }

  const { name, url } = params
  const cleanName = stripHiddenChars(name).trim()
  if (
    cleanName === '' ||
    cleanName !== name ||
    name.length > MCP_ADD_WEB_MAX_NAME_LENGTH
  ) {
    return {
      ok: false,
      reason: 'invalid_name',
      message: `The name must be 1 to ${MCP_ADD_WEB_MAX_NAME_LENGTH} characters, with no spaces at either end and no control or hidden characters.`,
    }
  }

  if (!url.includes('://')) {
    return {
      ok: false,
      reason: 'invalid_url',
      message:
        '--web needs a name, then an https:// address: claude mcp add --web <name> <url>.',
    }
  }

  let parsed: URL | null = null
  try {
    parsed = new URL(url)
  } catch {
    parsed = null
  }

  if (parsed?.protocol === 'http:') {
    if (isLocalPrivateOrIpv6Url(parsed)) {
      return {
        ok: false,
        reason: 'local_address',
        message: MCP_ADD_WEB_LOCAL_ADDRESS_ERROR,
      }
    }
    return {
      ok: false,
      reason: 'invalid_url',
      message:
        '--web needs an https:// address. To add an http address to your local config, remove --web and use --transport http.',
    }
  }

  if (parsed?.protocol === 'https:' && /[^ -~]/.test(extractRawHost(url))) {
    return {
      ok: false,
      reason: 'invalid_url',
      message: `--web needs the host name in ASCII, which here is ${parsed.hostname}. Use that in the address.`,
    }
  }

  if (
    !parsed ||
    parsed.protocol !== 'https:' ||
    url.length > MCP_ADD_WEB_MAX_URL_LENGTH ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    url.includes('#') ||
    /\s/.test(url) ||
    stripHiddenChars(url) !== url ||
    url.includes('${') ||
    hasPathDotSegments(url)
  ) {
    return {
      ok: false,
      reason: 'invalid_url',
      message: `--web needs an https:// address of at most ${MCP_ADD_WEB_MAX_URL_LENGTH} characters, with no spaces, ./ or ../ parts, # characters, user name or password, hidden characters or \${...} in it.`,
    }
  }

  if (isLocalPrivateOrIpv6Url(parsed)) {
    return {
      ok: false,
      reason: 'local_address',
      message: MCP_ADD_WEB_LOCAL_ADDRESS_ERROR,
    }
  }

  if (hasSecretInUrl(url, parsed)) {
    return {
      ok: false,
      reason: 'secret_in_url',
      message: formatSecretInUrlError(),
    }
  }

  return { ok: true, parsedUrl: parsed }
}

export type McpAddWebOptions = {
  unsupportedOptions?: readonly string[]
  featureEnabled?: boolean
  skipPoll?: boolean
  stdout?: Pick<NodeJS.WriteStream, 'write'>
  openUrl?: (url: string) => Promise<boolean> | undefined
}

export type McpAddWebOutcome = {
  ok: boolean
  outcome: string
  message: string
  url?: string
}

/**
 * Full `claude mcp add --web <name> <url>` flow.
 */
export async function runMcpAddWeb(
  name: string,
  url: string,
  opts: McpAddWebOptions = {},
): Promise<McpAddWebOutcome> {
  const out = opts.stdout ?? process.stdout
  if (opts.featureEnabled === undefined) {
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        refreshGrowthBookFeatures().catch(() => {}),
        new Promise<void>(resolve => {
          timeoutId = setTimeout(resolve, MCP_ADD_WEB_FEATURE_TIMEOUT_MS)
        }),
      ])
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId)
    }
  }
  const validation = validateMcpAddWebInputs({
    name,
    url,
    unsupportedOptions: opts.unsupportedOptions,
    featureEnabled: opts.featureEnabled,
  })
  if (!validation.ok) {
    logEvent('tengu_cli_mcp_add_web', {
      outcome:
        validation.reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      ok: false,
      outcome: validation.reason,
      message: validation.message,
    }
  }

  out.write('Checking your claude.ai connectors…\n')

  if (shouldAllowManagedMcpServersOnly()) {
    logEvent('tengu_cli_mcp_add_web', {
      outcome:
        'enterprise_lockdown' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      ok: false,
      outcome: 'enterprise_lockdown',
      message:
        "Your organization manages this computer's MCP servers, so claude.ai connectors don't load in Claude Code here. Ask your admin about adding this server to the managed settings.",
    }
  }

  clearClaudeAIMcpConfigsCache()
  const connectors = await fetchClaudeAIMcpConfigsIfEligible()
  const listStatus = getClaudeAiConnectorListStatus()
  if (listStatus === 'fetch_failed') {
    logEvent('tengu_cli_mcp_add_web', {
      outcome:
        'connector_list_fetch_failed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      ok: false,
      outcome: 'connector_list_fetch_failed',
      message:
        "Claude Code couldn't reach claude.ai to read your connectors. Check your network connection and try again.",
    }
  }
  if (listStatus !== 'settled') {
    logEvent('tengu_cli_mcp_add_web', {
      outcome:
        'no_connector_list' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      ok: false,
      outcome: 'no_connector_list',
      message: `Claude Code couldn't read your claude.ai connectors, so "${name}" wouldn't load here. Check that you're signed in with a claude.ai account (claude auth login), that claude.ai connectors aren't turned off, and that your network allows claude.ai, then try again.`,
    }
  }

  const normalizedUrl = validation.parsedUrl.href.replace(/\/+$/, '')
  const matchingEntries = Object.entries(connectors).filter(([, cfg]) => {
    const cfgUrl = (cfg as { url?: string }).url
    return (
      typeof cfgUrl === 'string' && cfgUrl.replace(/\/+$/, '') === normalizedUrl
    )
  })
  const isConnectorConnected = (cfg: unknown): boolean => {
    const c = cfg as { eligible?: boolean; ineligibleReason?: string }
    return (
      c.ineligibleReason === 'connected' ||
      (c.eligible !== false && c.ineligibleReason === undefined)
    )
  }
  const existingConnected = matchingEntries.find(([, cfg]) =>
    isConnectorConnected(cfg),
  )
  const existingOrgManaged = matchingEntries.find(([, cfg]) => {
    const reason = (cfg as { ineligibleReason?: string }).ineligibleReason
    return reason !== undefined && ORG_MANAGED_INELIGIBLE_REASONS.has(reason)
  })
  const existingTurnedOff =
    matchingEntries.length > 0 &&
    matchingEntries.every(([, cfg]) => {
      const reason = (cfg as { ineligibleReason?: string }).ineligibleReason
      return reason !== undefined && TURNED_OFF_INELIGIBLE_REASONS.has(reason)
    })

  const dirEntry =
    matchingEntries.length > 0
      ? undefined
      : await lookupClaudeAiConnectorDirectory(url)

  const effectiveName = dirEntry?.name ?? name
  const syntheticConfig = {
    type: 'claudeai-proxy' as const,
    url,
    id: 'mcpsrv_new',
    scope: 'claudeai' as const,
  }
  if (
    matchingEntries.length === 0 &&
    !isMcpServerAllowedByPolicy(effectiveName, syntheticConfig)
  ) {
    logEvent('tengu_cli_mcp_add_web', {
      outcome:
        'policy_blocked' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      ok: false,
      outcome: 'policy_blocked',
      message: `Your MCP settings or your organization's policy don't allow "${effectiveName}" in Claude Code.`,
    }
  }

  if (existingConnected) {
    logEvent('tengu_cli_mcp_add_web', {
      outcome:
        'already_connected' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      ok: true,
      outcome: 'already_connected',
      message: `A connector at that address is already connected on claude.ai.`,
    }
  }

  if (existingOrgManaged) {
    logEvent('tengu_cli_mcp_add_web', {
      outcome:
        'organization_connects' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      ok: true,
      outcome: 'organization_connects',
      message: `Your organization manages "${effectiveName}" on claude.ai, so no personal sign-in is required.`,
    }
  }

  if (existingTurnedOff) {
    logEvent('tengu_cli_mcp_add_web', {
      outcome:
        'turned_off_here' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      ok: false,
      outcome: 'turned_off_here',
      message: `"${effectiveName}" is turned off for Claude Code in your claude.ai connector settings.`,
    }
  }

  const handoffUrl =
    dirEntry?.connectUrl ?? buildCustomConnectorAddUrl(effectiveName, url)
  const isInteractiveTty =
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true &&
    !isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
  const canOpenBrowser = isInteractiveTty && !isHeadlessBrowserEnvironment()

  logEvent('tengu_mcp_claudeai_handoff_opened', {
    site: 'mcp_add_web' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    opened_browser: canOpenBrowser,
  })

  if (canOpenBrowser) {
    out.write(`Opening claude.ai for "${effectiveName}"…\n`)
    await (opts.openUrl ? opts.openUrl(handoffUrl) : openBrowser(handoffUrl))
  }
  out.write(
    `${canOpenBrowser ? "If the browser didn't open, visit:" : 'Open this link:'}\n  ${handoffUrl}\n\n`,
  )

  const instructions = dirEntry
    ? 'On claude.ai, press Connect.'
    : 'On claude.ai, check the name and address, add the connector, then connect it.'

  if (!isInteractiveTty || opts.skipPoll) {
    logEvent('tengu_cli_mcp_add_web', {
      outcome:
        'link_only' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      ok: true,
      outcome: 'link_only',
      message: instructions,
      url: handoffUrl,
    }
  }

  out.write(
    `${instructions}\nWaiting for connector on claude.ai (press Enter to stop waiting)…\n`,
  )
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  try {
    let stopped = false
    const ac = new AbortController()
    rl.on('SIGINT', () => rl.close())
    rl.on('close', () => {
      stopped = true
      ac.abort()
    })
    rl.on('line', () => {
      stopped = true
      ac.abort()
    })

    const deadline = Date.now() + MCP_ADD_WEB_MAX_WAIT_MS
    while (!stopped && Date.now() < deadline) {
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined
      try {
        await new Promise<void>(resolve => {
          onAbort = () => {
            if (timer !== undefined) clearTimeout(timer)
            resolve()
          }
          timer = setTimeout(resolve, MCP_ADD_WEB_POLL_INTERVAL_MS)
          ac.signal.addEventListener('abort', onAbort, { once: true })
        })
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        if (onAbort !== undefined) {
          ac.signal.removeEventListener('abort', onAbort)
        }
      }
      if (stopped) break
      clearClaudeAIMcpConfigsCache()
      const latest = await fetchClaudeAIMcpConfigsIfEligible()
      const found = Object.values(latest).some(cfg => {
        const cfgUrl = (cfg as { url?: string }).url
        return (
          typeof cfgUrl === 'string' &&
          cfgUrl.replace(/\/+$/, '') === normalizedUrl &&
          isConnectorConnected(cfg)
        )
      })
      if (found) {
        logEvent('tengu_cli_mcp_add_web', {
          outcome:
            'connected' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        return {
          ok: true,
          outcome: 'connected',
          message: `Connected "${effectiveName}" on claude.ai.`,
          url: handoffUrl,
        }
      }
    }

    return {
      ok: true,
      outcome: stopped ? 'stopped' : 'timed_out',
      message: stopped
        ? `Stopped waiting. Finish connecting "${effectiveName}" on claude.ai.`
        : `Stopped waiting after ${MCP_ADD_WEB_MAX_WAIT_MS / 60_000} minutes.`,
      url: handoffUrl,
    }
  } finally {
    rl.close()
  }
}

export function isMcpAddWebEnabled(): boolean {
  return (
    getFeatureValue_CACHED_MAY_BE_STALE(MCP_ADD_WEB_FLAG, false) === true ||
    isEnvTruthy(process.env.CLAUDE_CODE_ENABLE_MCP_ADD_WEB)
  )
}

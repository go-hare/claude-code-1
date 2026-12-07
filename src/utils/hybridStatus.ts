/**
 * Official 2.1.335 (#85) & 2.1.336 (#129) `chunk-ysc1teb9.js@17600`,
 * `chunk-85p6s3qf.js`, `chunk-ebntkcwj.js`, `chunk-3e0v947h.js`, `chunk-y9t67bh5.js`:
 * Shared Enterprise Admin Console `/status` row formatters for:
 * - `AWS profile` (`shownAwsProfile`)
 * - `Gateway sign-in` (`describeHybridGatewayAuth`, `describeGatewayIdpSignIn`)
 * - `Telemetry` (`describeHybridCollector`)
 */

import type {
  GatewayIdpConnection,
  GatewayIdpTokenSet,
} from '../services/oauth/gatewayIdp.js'

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip invisible/control chars from profile names
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/g

/**
 * Official 2.1.336 (#129 `chunk-3e0v947h.js` `shownAwsProfile`):
 * Returns a display-safe AWS profile name, or `undefined` when empty/unprintable.
 */
export function shownAwsProfile(
  profile: string | undefined | null,
): string | undefined {
  if (typeof profile !== 'string') return undefined
  if (/[\r\n]/.test(profile)) return undefined
  const cleaned = profile.replace(CONTROL_CHAR_RE, '').trim()
  if (!cleaned || cleaned.length > 128) return undefined
  return cleaned
}

export type HybridGatewayAuthStatusInput = {
  url: string
  email?: string
  expiresAtMs?: number
  userBaseUrl?: string
  provider?: 'firstParty' | 'bedrock'
}

function normalizeUrlOriginForCompare(raw: string | undefined): string | null {
  if (!raw?.trim()) return null
  try {
    const parsed = new URL(raw.trim())
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`
  } catch {
    return null
  }
}

/**
 * Official 2.1.336 (#129 `chunk-85p6s3qf.js` `describeHybridGatewayAuth`):
 * Formats the `/status` "Gateway sign-in" row, explaining signed-in state and
 * relation to user's `ANTHROPIC_BASE_URL` when set.
 */
export function describeHybridGatewayAuth(
  auth: HybridGatewayAuthStatusInput,
  nowMs: number = Date.now(),
): string {
  const host = (() => {
    try {
      return new URL(auth.url).host
    } catch {
      return auth.url
    }
  })()
  const isExpired = auth.expiresAtMs !== undefined && auth.expiresAtMs <= nowMs
  const parts: string[] = []
  if (isExpired) {
    parts.push(`expired for ${host} (run /login to sign in again)`)
  } else if (auth.email) {
    parts.push(`signed in as ${auth.email} via ${host}`)
  } else {
    parts.push(`signed in via ${host}`)
  }

  const userBase = auth.userBaseUrl?.trim()
  if (userBase) {
    const orgNorm = normalizeUrlOriginForCompare(auth.url)
    const userNorm = normalizeUrlOriginForCompare(userBase)
    if (orgNorm && userNorm && orgNorm === userNorm) {
      parts.push('matches ANTHROPIC_BASE_URL')
    } else {
      parts.push(
        `used by your organization instead of ANTHROPIC_BASE_URL (${userBase})`,
      )
    }
  }
  return parts.join(' · ')
}

/**
 * Official 2.1.336 (#129 `chunk-ebntkcwj.js` `describeGatewayIdpSignIn`):
 * Formats the `/status` "Gateway sign-in" row for an org IdP sign-in
 * (both Claude gateway and Amazon Bedrock proxy).
 */
export function describeGatewayIdpSignIn(
  connection: GatewayIdpConnection | undefined,
  tokens: GatewayIdpTokenSet | undefined,
  nowMs: number = Date.now(),
  whyNoSignIn?: string,
  isBedrockProxy?: boolean,
  userBaseUrl?: string,
): string | undefined {
  if (!connection) return undefined
  const target =
    isBedrockProxy || connection.provider === 'bedrock'
      ? 'Amazon Bedrock proxy'
      : 'organization gateway'
  const host = (() => {
    try {
      return new URL(connection.url).host
    } catch {
      return connection.url
    }
  })()

  if (whyNoSignIn) {
    return `${target} at ${host} · ${whyNoSignIn}`
  }
  if (!tokens) {
    return `not signed in to ${target} at ${host} (run /login)`
  }
  if (tokens.expiresAtMs <= nowMs) {
    return `expired for ${target} at ${host} (run /login)`
  }
  const base = tokens.signedInAs
    ? `signed in as ${tokens.signedInAs} for ${target} at ${host}`
    : `signed in for ${target} at ${host}`

  const userBase = userBaseUrl?.trim()
  if (userBase && !isBedrockProxy && connection.provider !== 'bedrock') {
    const orgNorm = normalizeUrlOriginForCompare(connection.url)
    const userNorm = normalizeUrlOriginForCompare(userBase)
    if (orgNorm && userNorm && orgNorm !== userNorm) {
      return `${base} · overrides ANTHROPIC_BASE_URL (${userBase})`
    }
  }
  return base
}

export type HybridCollectorStatusInput = {
  endpoint: string
  withheldReason?: string
  env?: Record<string, string | undefined>
  headersHelperFailed?: boolean
}

function isTruthyFlag(val: string | undefined): boolean {
  if (!val) return false
  const lower = val.trim().toLowerCase()
  return lower === '1' || lower === 'true' || lower === 'yes'
}

/**
 * Official 2.1.335 (#85 `chunk-y9t67bh5.js` `describeHybridCollector`):
 * Formats the `/status` "Telemetry" row for an Enterprise Admin Console collector.
 */
export function describeHybridCollector(
  collector: HybridCollectorStatusInput,
): string {
  const host = (() => {
    try {
      return new URL(collector.endpoint).host
    } catch {
      return collector.endpoint
    }
  })()
  if (collector.withheldReason) {
    return `not sent to ${host}: ${collector.withheldReason}`
  }
  const env = collector.env ?? {}
  const logged: string[] = []
  if (isTruthyFlag(env.OTEL_LOG_USER_PROMPTS)) logged.push('your prompts')
  if (isTruthyFlag(env.OTEL_LOG_ASSISTANT_RESPONSES)) {
    logged.push("Claude's responses")
  }
  if (isTruthyFlag(env.OTEL_LOG_TOOL_DETAILS)) logged.push('tool details')
  if (isTruthyFlag(env.OTEL_LOG_TOOL_CONTENT)) logged.push('tool content')
  if (isTruthyFlag(env.OTEL_LOG_RAW_API_BODIES)) {
    logged.push('full API requests and responses')
  }
  const loggingSummary =
    logged.length > 0
      ? `logging ${logged.join(', ')}`
      : 'logging of prompts, responses and tool content is off'
  const helperSuffix = collector.headersHelperFailed
    ? " · your organization's headers helper failed"
    : ''
  return `configured to send to ${host} (set by your organization) · ${loggingSummary}${helperSuffix}`
}

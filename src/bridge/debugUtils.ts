import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import { jsonStringify } from '../utils/slowOperations.js'

const DEBUG_MSG_LIMIT = 2000

const SECRET_FIELD_NAMES = [
  'CLAUDE_CODE_SESSION_ACCESS_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'session_ingress_token',
  'environment_secret',
  'access_token',
  'refresh_token',
  'work_secret',
  'authorization',
  'x-api-key',
  'x-trusted-device-token',
  'api_key',
  'secret',
  'token',
]

// Matches both plain JSON ("field":"value") and escaped nested JSON
// (\"field\":\"value\") case-insensitively. All secret/token fields are
// fully redacted so no token prefix/suffix characters leak into logs.
const SECRET_JSON_PATTERN = new RegExp(
  `(\\\\?)"(${SECRET_FIELD_NAMES.join('|')})\\1"\\s*:\\s*\\1"((?:(?!\\1")(?:[^\\\\]|\\\\.))*)\\1"`,
  'gi',
)

const HEADER_SECRET_PATTERN =
  /\b(x-api-key|x-trusted-device-token)(\s*:\s*)(?!\[REDACTED\])[^\s"',;}\]]+/gi

const BEARER_TOKEN_PATTERN = /\b(Bearer[ \t]+)[A-Za-z0-9._~+/=-]+/gi

const ANTHROPIC_KEY_PATTERN = /\bsk-ant-[A-Za-z0-9_-]+/gi

export function redactSecrets(s: string): string {
  return s
    .replace(
      SECRET_JSON_PATTERN,
      (_match, quoteEsc: string, field: string) =>
        `${quoteEsc}"${field}${quoteEsc}":${quoteEsc}"[REDACTED]${quoteEsc}"`,
    )
    .replace(HEADER_SECRET_PATTERN, '$1$2[REDACTED]')
    .replace(BEARER_TOKEN_PATTERN, '$1[REDACTED]')
    .replace(ANTHROPIC_KEY_PATTERN, '[REDACTED]')
}

/**
 * Returns true iff `rawUrl` parses as a valid HTTP(S) URL without embedded
 * credentials whose hostname is strictly a canonical loopback address
 * (`localhost`, `127.0.0.1`, or `[::1]`).
 */
export function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return false
    }
    const authorityMatch = /^https?:\/\/([^/?#]+)/i.exec(rawUrl.trim())
    if (!authorityMatch) return false
    const rawAuthority = authorityMatch[1]!
    const rawHost = rawAuthority.startsWith('[')
      ? rawAuthority.slice(0, rawAuthority.indexOf(']') + 1).toLowerCase()
      : rawAuthority.split(':')[0]!.toLowerCase()
    const lower = parsed.hostname.toLowerCase()
    if (lower === 'localhost') return rawHost === 'localhost'
    if (lower === '127.0.0.1') return rawHost === '127.0.0.1'
    if (lower === '::1' || lower === '[::1]') return rawHost === '[::1]'
    return false
  } catch {
    return false
  }
}

/**
 * Returns true when `rawUrl` uses plaintext `http:` for a non-localhost host.
 */
export function isInsecureNonLocalhostHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' && !isLocalhostUrl(rawUrl)
  } catch {
    return rawUrl.toLowerCase().startsWith('http://')
  }
}

/** Truncate a string for debug logging, redacting secrets and collapsing newlines. */
export function debugTruncate(s: string): string {
  const flat = redactSecrets(s).replace(/\n/g, '\\n')
  if (flat.length <= DEBUG_MSG_LIMIT) {
    return flat
  }
  return flat.slice(0, DEBUG_MSG_LIMIT) + `... (${flat.length} chars)`
}

/** Truncate a JSON-serializable value for debug logging. */
export function debugBody(data: unknown): string {
  const raw = typeof data === 'string' ? data : jsonStringify(data)
  const s = redactSecrets(raw)
  if (s.length <= DEBUG_MSG_LIMIT) {
    return s
  }
  return s.slice(0, DEBUG_MSG_LIMIT) + `... (${s.length} chars)`
}

/**
 * Extract a descriptive error message from an axios error (or any error).
 * For HTTP errors, appends the server's response body message if available,
 * since axios's default message only includes the status code.
 */
export function describeAxiosError(err: unknown): string {
  const msg = errorMessage(err)
  if (err && typeof err === 'object' && 'response' in err) {
    const response = (err as { response?: { data?: unknown } }).response
    if (response?.data && typeof response.data === 'object') {
      const data = response.data as Record<string, unknown>
      const detail =
        typeof data.message === 'string'
          ? data.message
          : typeof data.error === 'object' &&
              data.error &&
              'message' in data.error &&
              typeof (data.error as Record<string, unknown>).message ===
                'string'
            ? (data.error as Record<string, unknown>).message
            : undefined
      if (detail) {
        return `${msg}: ${detail}`
      }
    }
  }
  return msg
}

/**
 * Extract the HTTP status code from an axios error, if present.
 * Returns undefined for non-HTTP errors (e.g. network failures).
 */
export function extractHttpStatus(err: unknown): number | undefined {
  if (
    err &&
    typeof err === 'object' &&
    'response' in err &&
    (err as { response?: { status?: unknown } }).response &&
    typeof (err as { response: { status?: unknown } }).response.status ===
      'number'
  ) {
    return (err as { response: { status: number } }).response.status
  }
  return undefined
}

/**
 * Pull a human-readable message out of an API error response body.
 * Checks `data.message` first, then `data.error.message`.
 */
export function extractErrorDetail(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined
  if ('message' in data && typeof data.message === 'string') {
    return data.message
  }
  if (
    'error' in data &&
    data.error !== null &&
    typeof data.error === 'object' &&
    'message' in data.error &&
    typeof data.error.message === 'string'
  ) {
    return data.error.message
  }
  return undefined
}

/**
 * Log a bridge init skip — debug message + `tengu_bridge_repl_skipped`
 * analytics event. Centralizes the event name and the AnalyticsMetadata
 * cast so call sites don't each repeat the 5-line boilerplate.
 */
export function logBridgeSkip(
  reason: string,
  debugMsg?: string,
  v2?: boolean,
): void {
  if (debugMsg) {
    logForDebugging(debugMsg)
  }
  logEvent('tengu_bridge_repl_skipped', {
    reason:
      reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...(v2 !== undefined && { v2 }),
  })
}

/**
 * Official 2.1.341 (#199): `customHeadersHelper` setting — runs a configured
 * command that prints a JSON object of HTTP headers for model requests (e.g.
 * gateways needing short-lived tokens), cached by
 * `CLAUDE_CODE_CUSTOM_HEADERS_HELPER_TTL_MS`.
 *
 * Security invariants:
 * - Validates HTTP header names and values (`customHeadersHelper failed: it printed an invalid HTTP header name or value`).
 * - Rejects forbidden headers (`Authorization`, `Host`, `x-api-key`, `If-*`, `anthropic-*`).
 * - Disables HTTP redirects whenever `customHeadersHelper` is set (`Redirects are not followed with customHeadersHelper set`).
 */

import { execSync } from 'child_process'
import { logForDebugging } from '../debug.js'
import { parsePositiveEnvInt } from '../envUtils.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import {
  getInitialSettings,
  getSettingsForSource,
} from '../settings/settings.js'

export const DEFAULT_CUSTOM_HEADERS_HELPER_TTL_MS = 300_000

export const CUSTOM_HEADERS_INVALID_ERROR =
  'customHeadersHelper failed: it printed an invalid HTTP header name or value'
export const CUSTOM_HEADERS_FORBIDDEN_ERROR =
  "customHeadersHelper failed: it can't set Authorization, Host, x-api-key, If-* or anthropic-* headers"
export const CUSTOM_HEADERS_NO_REDIRECT_ERROR =
  'Redirects are not followed with customHeadersHelper set'

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
// RFC 7230 / Fetch header value: printable ASCII + HTAB + obs-text, no CR/LF/NUL
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional HTTP header control-char check
const HTTP_HEADER_VALUE_DISALLOWED_RE = /[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/

const EXACT_FORBIDDEN_HEADERS = new Set(['authorization', 'host', 'x-api-key'])

export function isForbiddenCustomHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase()
  if (EXACT_FORBIDDEN_HEADERS.has(lower)) return true
  if (lower.startsWith('if-') || lower.startsWith('anthropic-')) return true
  return false
}

export function validateCustomHeadersRecord(
  raw: unknown,
): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(CUSTOM_HEADERS_INVALID_ERROR)
  }
  const result: Record<string, string> = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      !HTTP_HEADER_NAME_RE.test(key) ||
      typeof val !== 'string' ||
      HTTP_HEADER_VALUE_DISALLOWED_RE.test(val)
    ) {
      throw new Error(CUSTOM_HEADERS_INVALID_ERROR)
    }
    if (isForbiddenCustomHeaderName(key)) {
      throw new Error(CUSTOM_HEADERS_FORBIDDEN_ERROR)
    }
    result[key] = val
  }
  return result
}

export function getCustomHeadersHelperCommand(): string | undefined {
  const settings = getInitialSettings()
  const cmd =
    getSettingsForSource('policySettings')?.customHeadersHelper ??
    getSettingsForSource('flagSettings')?.customHeadersHelper ??
    settings.customHeadersHelper
  return typeof cmd === 'string' && cmd.trim().length > 0
    ? cmd.trim()
    : undefined
}

export function getCustomHeadersHelperTtlMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return (
    parsePositiveEnvInt(env.CLAUDE_CODE_CUSTOM_HEADERS_HELPER_TTL_MS) ??
    DEFAULT_CUSTOM_HEADERS_HELPER_TTL_MS
  )
}

type CachedCustomHeaders = {
  command: string
  headers: Record<string, string>
  expiresAtMs: number
}

type CustomHeadersCacheSlotState = {
  cachedHeaders: CachedCustomHeaders | null
}

const customHeadersCacheSlot = new HostSlot<CustomHeadersCacheSlotState>(
  () => ({
    cachedHeaders: null,
  }),
)

function getCustomHeadersCacheState(): CustomHeadersCacheSlotState {
  return customHeadersCacheSlot.of(getBootstrapSessionHost())
}

export function clearCustomHeadersHelperCache(): void {
  getCustomHeadersCacheState().cachedHeaders = null
}

/**
 * Resolve custom HTTP headers from `customHeadersHelper` (cached for TTL).
 * Returns `null` if no `customHeadersHelper` is configured.
 */
export function resolveCustomHeadersFromHelper(opts?: {
  command?: string
  nowMs?: number
  env?: NodeJS.ProcessEnv
  execFn?: (cmd: string) => string
}): Record<string, string> | null {
  const command = opts?.command ?? getCustomHeadersHelperCommand()
  if (!command) return null

  const now = opts?.nowMs ?? Date.now()
  const cacheState = getCustomHeadersCacheState()
  if (
    cacheState.cachedHeaders &&
    cacheState.cachedHeaders.command === command &&
    now < cacheState.cachedHeaders.expiresAtMs
  ) {
    return { ...cacheState.cachedHeaders.headers }
  }

  let stdout: string
  try {
    stdout = opts?.execFn
      ? opts.execFn(command)
      : execSync(command, {
          encoding: 'utf8',
          timeout: 10_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logForDebugging(`customHeadersHelper execution failed: ${msg}`, {
      level: 'warn',
    })
    throw new Error(`customHeadersHelper failed: ${msg}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch {
    throw new Error(CUSTOM_HEADERS_INVALID_ERROR)
  }

  const validated = validateCustomHeadersRecord(parsed)
  const ttlMs = getCustomHeadersHelperTtlMs(opts?.env)
  cacheState.cachedHeaders = {
    command,
    headers: validated,
    expiresAtMs: now + ttlMs,
  }
  return { ...validated }
}

/**
 * Wrap a fetch implementation to disable HTTP redirects whenever
 * `customHeadersHelper` is active so short-lived gateway tokens are never
 * leaked across redirect targets.
 */
export function createNoRedirectFetchForCustomHeadersHelper(
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await baseFetch(input, {
      ...init,
      redirect: 'manual',
    })
    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.headers.get('location')
    ) {
      throw new Error(CUSTOM_HEADERS_NO_REDIRECT_ERROR)
    }
    return response
  }) as typeof fetch
}

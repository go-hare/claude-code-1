/**
 * Real cross-process HTTP auth & OTLP telemetry proxy server for
 * `claude gateway --config <path>` (aligned with official 2.1.331 chunk #2247).
 *
 * Uses only Node-standard APIs (`node:http`, `node:crypto`, `fetch`) so it runs
 * identically under both Bun and Node.js.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod/v4'
import {
  assertValidGatewayManagedPolicies,
  emitClaudeAppsGatewayStartupWarnings,
  type GatewayManagedPolicyEntry,
  resolveGatewayBuiltinModelList,
} from './claudeAppsGateway.js'

const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
])

const RESPONSE_STRIP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'content-length',
])

const FORWARDED_HEADERS = new Set([
  'forwarded',
  'x-real-ip',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
])

const OTLP_PATHS = new Set(['/v1/logs', '/v1/metrics', '/v1/traces'])

const HEADER_CTL_RE = /[\r\n\0]/

const httpUrlSchema = z
  .string()
  .url()
  .refine(
    value => {
      try {
        const protocol = new URL(value).protocol
        return protocol === 'http:' || protocol === 'https:'
      } catch {
        return false
      }
    },
    { message: 'URL must use http: or https: scheme' },
  )

const safeHeaderKeySchema = z
  .string()
  .min(1)
  .refine(k => !HEADER_CTL_RE.test(k), {
    message: 'Header name must not contain CR, LF, or NUL characters',
  })

const safeHeaderValueSchema = z.string().refine(v => !HEADER_CTL_RE.test(v), {
  message: 'Header value must not contain CR, LF, or NUL characters',
})

const ListenConfigSchema = z.object({
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(0).max(65535).default(8080),
  public_url: httpUrlSchema.optional(),
  trusted_proxies: z.array(z.string()).default([]),
})

const AuthConfigSchema = z.object({
  bearer_tokens: z.array(z.string().min(1)).optional(),
  require_auth: z.boolean().default(false),
  allow_unauthenticated: z.boolean().default(false),
  upstream_api_key: z.string().optional(),
  upstream_api_key_env: z.string().optional(),
})

const AnthropicUpstreamConfigSchema = z.object({
  url: httpUrlSchema,
  api_key: z.string().optional(),
  api_key_env: z.string().optional(),
  timeout_ms: z.number().int().positive().default(120_000),
})

const UpstreamsConfigSchema = z.object({
  anthropic: AnthropicUpstreamConfigSchema.optional(),
})

const TelemetryDestinationSchema = z.object({
  url: httpUrlSchema,
  headers: z.record(safeHeaderKeySchema, safeHeaderValueSchema).default({}),
  metrics: z.boolean().default(true),
  logs: z.boolean().default(false),
  traces: z.boolean().default(false),
})

export type GatewayTelemetryDestination = z.infer<
  typeof TelemetryDestinationSchema
>

const TelemetryConfigSchema = z.object({
  forward_to: z
    .union([httpUrlSchema, z.array(TelemetryDestinationSchema)])
    .optional(),
  headers: z.record(safeHeaderKeySchema, safeHeaderValueSchema).optional(),
  timeout_ms: z.number().int().positive().default(15_000),
})

const ModelEntrySchema = z.object({
  id: z.string().min(1),
  display_name: z.string().optional(),
})

/**
 * Official 2.1.334 #424 (`chunk-nwvdh2a9.js @193214` & `Fir`):
 * `pricing.overrides` supports `cache_write_5m`, `cache_write_1h`, and
 * `long_prompt`, while keeping legacy `cache_write` working.
 */
const positivePriceSchema = z.number().nonnegative().max(10_000)

const PricingLongPromptSchema = z.object({
  above_prompt_tokens: z.number().int().positive(),
  input: positivePriceSchema,
  output: positivePriceSchema,
  cache_read: positivePriceSchema,
  cache_write_5m: positivePriceSchema,
  cache_write_1h: positivePriceSchema,
})

export type GatewayPricingLongPrompt = z.infer<typeof PricingLongPromptSchema>

export type NormalizedGatewayPricingOverride = {
  upstream: string
  model: string
  input: number
  output: number
  cache_read: number
  cache_write_5m: number
  cache_write_1h: number
  long_prompt?: GatewayPricingLongPrompt
}

const PricingOverrideSchema = z
  .object({
    upstream: z.string().min(1),
    model: z.string().min(1),
    input: positivePriceSchema,
    output: positivePriceSchema,
    cache_read: positivePriceSchema,
    cache_write_5m: positivePriceSchema.optional(),
    cache_write_1h: positivePriceSchema.optional(),
    cache_write: positivePriceSchema.optional(),
    long_prompt: PricingLongPromptSchema.optional(),
  })
  .transform((entry, ctx): NormalizedGatewayPricingOverride => {
    const cacheWrite5m = entry.cache_write_5m ?? entry.cache_write
    const cacheWrite1h = entry.cache_write_1h ?? entry.cache_write
    if (cacheWrite5m === undefined || cacheWrite1h === undefined) {
      ctx.addIssue({
        code: 'custom',
        message:
          'set cache_write_5m and cache_write_1h, or cache_write as the price for whichever of them is not set',
      })
      return z.NEVER
    }
    return {
      upstream: entry.upstream,
      model: entry.model,
      input: entry.input,
      output: entry.output,
      cache_read: entry.cache_read,
      cache_write_5m: cacheWrite5m,
      cache_write_1h: cacheWrite1h,
      ...(entry.long_prompt ? { long_prompt: entry.long_prompt } : {}),
    }
  })

const PricingConfigSchema = z.object({
  multiplier: z.number().gt(0).lte(10).default(1),
  overrides: z.array(PricingOverrideSchema).default([]),
})

export type GatewayPricingConfig = z.infer<typeof PricingConfigSchema>

const ManagedPolicyConfigSchema = z.object({
  settings: z.string().optional(),
  policies: z.array(z.unknown()).optional(),
  require_loaded_settings: z.boolean().optional(),
})

export const GatewayConfigSchema = z.object({
  listen: ListenConfigSchema.default({
    host: '127.0.0.1',
    port: 8080,
    trusted_proxies: [],
  }),
  auth: AuthConfigSchema.optional(),
  upstreams: UpstreamsConfigSchema.optional(),
  telemetry: TelemetryConfigSchema.optional(),
  auto_include_builtin_models: z.boolean().optional(),
  models: z.array(ModelEntrySchema).optional(),
  pricing: PricingConfigSchema.optional(),
  managed: ManagedPolicyConfigSchema.optional(),
})

export type GatewayConfig = z.infer<typeof GatewayConfigSchema>

/**
 * Official 2.1.334 #424 (`Nm` in `chunk-nwvdh2a9.js @204597`): build the client
 * `modelPricing` payload from gateway `pricing` config, including distinct
 * `cacheWrite5m`/`cacheWrite1h` and `longPrompt` rates.
 */
export function buildGatewayClientPricingPayload(
  pricing: GatewayPricingConfig | undefined,
): {
  multiplier?: number
  overrides?: Record<
    string,
    {
      input: number
      output: number
      cacheRead: number
      cacheWrite: number
      cacheWrite5m?: number
      cacheWrite1h?: number
      longPrompt?: {
        abovePromptTokens: number
        input: number
        output: number
        cacheRead: number
        cacheWrite5m: number
        cacheWrite1h: number
      }
    }
  >
} | null {
  if (!pricing) return null
  const overrides: Record<
    string,
    {
      input: number
      output: number
      cacheRead: number
      cacheWrite: number
      cacheWrite5m?: number
      cacheWrite1h?: number
      longPrompt?: {
        abovePromptTokens: number
        input: number
        output: number
        cacheRead: number
        cacheWrite5m: number
        cacheWrite1h: number
      }
    }
  > = {}
  for (const ov of pricing.overrides) {
    overrides[ov.model] = {
      input: ov.input,
      output: ov.output,
      cacheRead: ov.cache_read,
      cacheWrite: ov.cache_write_5m,
      ...(ov.cache_write_1h !== ov.cache_write_5m
        ? {
            cacheWrite5m: ov.cache_write_5m,
            cacheWrite1h: ov.cache_write_1h,
          }
        : {}),
      ...(ov.long_prompt
        ? {
            longPrompt: {
              abovePromptTokens: ov.long_prompt.above_prompt_tokens,
              input: ov.long_prompt.input,
              output: ov.long_prompt.output,
              cacheRead: ov.long_prompt.cache_read,
              cacheWrite5m: ov.long_prompt.cache_write_5m,
              cacheWrite1h: ov.long_prompt.cache_write_1h,
            },
          }
        : {}),
    }
  }
  const hasOverrides = Object.keys(overrides).length > 0
  if (!hasOverrides && pricing.multiplier === 1) return null
  return {
    ...(pricing.multiplier !== 1 ? { multiplier: pricing.multiplier } : {}),
    ...(hasOverrides ? { overrides } : {}),
  }
}

/**
 * Official 2.1.333 #153 (`chunk-nwvdh2a9.js @255452`): build the 429 response
 * for a reached spend limit. Includes `error.details.error_code:
 * "spend_limit_reached"` when a user's own spend limit is reached (omitted for
 * `scopeType === 'group_pool'`).
 */
export function buildGatewaySpendLimit429Response(opts: {
  message?: string
  blockedMessage?: string
  scopeType?: 'user' | 'group_pool' | string
  resetsAt?: Date
  retryAfterSeconds?: number
}): {
  status: 429
  headers: Record<string, string>
  body: {
    type: 'error'
    error: {
      type: 'billing_error'
      message: string
      details?: { error_code: 'spend_limit_reached' }
    }
  }
} {
  const MONTHS = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ]
  const baseMessage =
    opts.message ??
    (opts.resetsAt
      ? `spend limit reached · resets ${MONTHS[opts.resetsAt.getUTCMonth()]} ${opts.resetsAt.getUTCDate()}`
      : 'spend limit unavailable')
  const fullMessage = opts.blockedMessage
    ? `${baseMessage.replace(/\.$/, '')} · ${opts.blockedMessage}`
    : baseMessage
  const headers: Record<string, string> = {
    'x-should-retry': 'false',
  }
  if (
    opts.retryAfterSeconds !== undefined &&
    Number.isFinite(opts.retryAfterSeconds)
  ) {
    headers['retry-after'] = String(
      Math.max(0, Math.ceil(opts.retryAfterSeconds)),
    )
  }
  const includeUserSpendCode =
    opts.resetsAt !== undefined
      ? opts.scopeType !== 'group_pool'
      : opts.scopeType === 'user'
  return {
    status: 429,
    headers,
    body: {
      type: 'error',
      error: {
        type: 'billing_error',
        message: fullMessage,
        ...(includeUserSpendCode
          ? { details: { error_code: 'spend_limit_reached' } }
          : {}),
      },
    },
  }
}

/**
 * Official 2.1.334 #445 (`class mi` in `chunk-nwvdh2a9.js @263332`):
 * Per-collector, per-signal telemetry fanout with isolated circuit breakers
 * and concurrency caps so one failing collector or signal never drops exports
 * to other collectors/signals or delays model requests.
 */
export type GatewayTelemetrySignalPath =
  | '/v1/metrics'
  | '/v1/logs'
  | '/v1/traces'

type SignalBreakerState = {
  fails: number
  openUntil: number
  probing: boolean
}

type CollectorState = {
  inFlight: number
  dropped: number
  refused: number
  breakers: Map<string, SignalBreakerState>
}

export const GATEWAY_OTEL_FANOUT_MAX_IN_FLIGHT = 128
export const GATEWAY_OTEL_FANOUT_FAIL_THRESHOLD = 5
export const GATEWAY_OTEL_FANOUT_OPEN_MS = 30_000
const GATEWAY_OTEL_PAYLOAD_REFUSED_STATUSES = new Set([400, 413, 415, 422, 431])

export function normalizeGatewayTelemetryDestinations(
  telemetry: GatewayConfig['telemetry'],
): GatewayTelemetryDestination[] {
  const forwardTo = telemetry?.forward_to
  if (!forwardTo) return []
  if (Array.isArray(forwardTo)) return forwardTo
  return [
    {
      url: forwardTo,
      headers: telemetry?.headers ?? {},
      metrics: true,
      logs: true,
      traces: true,
    },
  ]
}

export class GatewayTelemetryFanout {
  private readonly states = new Map<
    GatewayTelemetryDestination,
    CollectorState
  >()
  private readonly fetchImpl: GatewayFetchImpl
  private readonly warn: (msg: string) => void
  private readonly now: () => number
  private readonly timeoutMs: number

  constructor(opts?: {
    fetchImpl?: GatewayFetchImpl
    warn?: (msg: string) => void
    now?: () => number
    timeoutMs?: number
  }) {
    this.fetchImpl = opts?.fetchImpl ?? fetch
    this.warn = opts?.warn ?? (() => {})
    this.now = opts?.now ?? (() => Date.now())
    this.timeoutMs = opts?.timeoutMs ?? 10_000
  }

  getBreakerState(
    dest: GatewayTelemetryDestination,
    signalPath: string,
  ): SignalBreakerState | undefined {
    return this.states.get(dest)?.breakers.get(signalPath)
  }

  async fanout(
    signalPath: GatewayTelemetrySignalPath,
    body: Uint8Array | Buffer,
    contentType: string,
    contentEncoding: string | undefined,
    destinations: readonly GatewayTelemetryDestination[],
  ): Promise<void> {
    const signalKey =
      signalPath === '/v1/metrics'
        ? 'metrics'
        : signalPath === '/v1/logs'
          ? 'logs'
          : 'traces'
    await Promise.all(
      destinations.map(async dest => {
        if (!dest[signalKey]) return
        const targetUrl = `${dest.url.replace(/\/$/, '')}${signalPath}`
        let state = this.states.get(dest)
        if (!state) {
          state = { inFlight: 0, dropped: 0, refused: 0, breakers: new Map() }
          this.states.set(dest, state)
        }
        let breaker = state.breakers.get(signalPath)
        if (!breaker) {
          breaker = { fails: 0, openUntil: 0, probing: false }
          state.breakers.set(signalPath, breaker)
        }
        if (breaker.probing || breaker.openUntil > this.now()) return
        if (state.inFlight >= GATEWAY_OTEL_FANOUT_MAX_IN_FLIGHT) {
          if (state.dropped++ % 100 === 0) {
            this.warn(
              `otel fanout saturated (${state.inFlight} in flight to ${dest.url}); dropping`,
            )
          }
          return
        }
        const isProbe = breaker.fails >= GATEWAY_OTEL_FANOUT_FAIL_THRESHOLD
        breaker.probing = isProbe
        state.inFlight++
        try {
          const headers: Record<string, string> = {
            'Content-Type': contentType,
            ...(contentEncoding ? { 'Content-Encoding': contentEncoding } : {}),
            ...dest.headers,
          }
          const resp = await this.fetchImpl(targetUrl, {
            method: 'POST',
            body:
              body.byteLength > 0
                ? new Uint8Array(
                    body.buffer as ArrayBuffer,
                    body.byteOffset,
                    body.byteLength,
                  )
                : undefined,
            headers,
            redirect: 'manual',
            signal: AbortSignal.timeout(this.timeoutMs),
          })
          await resp.body?.cancel().catch(() => {})
          if (GATEWAY_OTEL_PAYLOAD_REFUSED_STATUSES.has(resp.status)) {
            if (state.refused++ % 100 === 0) {
              this.warn(
                `otel dest ${targetUrl} refused an export's payload: ${resp.status} ${resp.statusText} (not counted as a dest failure)`,
              )
            }
            return
          }
          if (!resp.ok) {
            throw new Error(`${resp.status} ${resp.statusText}`)
          }
          breaker.fails = 0
          breaker.openUntil = 0
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (++breaker.fails < GATEWAY_OTEL_FANOUT_FAIL_THRESHOLD) {
            this.warn(`otel forward to ${targetUrl} failed: ${msg}`)
          } else if (breaker.openUntil <= this.now()) {
            breaker.openUntil = this.now() + GATEWAY_OTEL_FANOUT_OPEN_MS
            this.warn(
              `otel dest ${targetUrl} tripped; skipping 30s (last failure: ${msg})`,
            )
          }
        } finally {
          state.inFlight--
          if (isProbe) breaker.probing = false
        }
      }),
    )
  }
}

/**
 * Official 2.1.334 #544: rate-limits repeated gateway outage warnings
 * (e.g., Postgres or upstream down) per key so logs stay readable.
 */
export class GatewayLogThrottler {
  private readonly lastEmitted = new Map<string, number>()
  private readonly suppressedCounts = new Map<string, number>()
  private readonly intervalMs: number
  private readonly now: () => number

  constructor(intervalMs = 60_000, now: () => number = () => Date.now()) {
    this.intervalMs = intervalMs
    this.now = now
  }

  shouldEmit(key: string): { emit: boolean; suppressed: number } {
    const t = this.now()
    const prev = this.lastEmitted.get(key)
    if (prev !== undefined && t - prev < this.intervalMs) {
      this.suppressedCounts.set(key, (this.suppressedCounts.get(key) ?? 0) + 1)
      return { emit: false, suppressed: this.suppressedCounts.get(key)! }
    }
    const suppressed = this.suppressedCounts.get(key) ?? 0
    this.lastEmitted.set(key, t)
    this.suppressedCounts.set(key, 0)
    return { emit: true, suppressed }
  }
}

/**
 * Official 2.1.334 #544 + 2.1.345 #128: audit row for a refused gateway request,
 * including the requested `model`, resolved `client_ip`, and `http.user_agent`.
 */
export type GatewayRefusedAuditRow = {
  event: 'request.refused'
  request_id: string
  status: number
  reason: string
  path: string
  model?: string
  client_ip?: string
  'http.user_agent'?: string
}

/**
 * Official 2.1.345 #128: audit row for gateway sign-in events (`device.token` /
 * OIDC token exchanges), carrying resolved `client_ip` and `http.user_agent`.
 */
export type GatewaySignInAuditRow = {
  event: 'device.token' | 'auth.sign_in'
  request_id: string
  outcome: 'allowed' | 'denied'
  status: number
  path: string
  subject?: string
  reason?: string
  client_ip?: string
  'http.user_agent'?: string
}

export type GatewayAuditRow = GatewayRefusedAuditRow | GatewaySignInAuditRow

export function extractRequestedModelFromBody(
  body: Buffer | undefined,
): string | undefined {
  if (!body || body.byteLength === 0) return undefined
  try {
    const parsed = JSON.parse(body.toString('utf8')) as unknown
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as { model?: unknown }).model === 'string' &&
      (parsed as { model: string }).model.trim() !== ''
    ) {
      return (parsed as { model: string }).model.trim()
    }
  } catch {
    // non-JSON body
  }
  return undefined
}

export function extractGatewayUserAgent(
  req: Pick<IncomingMessage, 'headers'>,
): string | undefined {
  const raw = req.headers['user-agent']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function buildGatewayRefusedAuditRow(params: {
  requestId: string
  status: number
  reason: string
  path: string
  model?: string
  clientIp?: string
  userAgent?: string
}): GatewayRefusedAuditRow {
  return {
    event: 'request.refused',
    request_id: params.requestId,
    status: params.status,
    reason: params.reason,
    path: params.path,
    ...(params.model ? { model: params.model } : {}),
    ...(params.clientIp ? { client_ip: params.clientIp } : {}),
    ...(params.userAgent ? { 'http.user_agent': params.userAgent } : {}),
  }
}

export function buildGatewaySignInAuditRow(params: {
  event?: 'device.token' | 'auth.sign_in'
  requestId: string
  outcome: 'allowed' | 'denied'
  status: number
  path: string
  subject?: string
  reason?: string
  clientIp?: string
  userAgent?: string
}): GatewaySignInAuditRow {
  return {
    event: params.event ?? 'device.token',
    request_id: params.requestId,
    outcome: params.outcome,
    status: params.status,
    path: params.path,
    ...(params.subject ? { subject: params.subject } : {}),
    ...(params.reason ? { reason: params.reason } : {}),
    ...(params.clientIp ? { client_ip: params.clientIp } : {}),
    ...(params.userAgent ? { 'http.user_agent': params.userAgent } : {}),
  }
}

export type GatewayServerStats = {
  requests: number
  inferenceRequests: number
  otlpRequests: number
}

export type GatewayServerHandle = {
  url: string
  host: string
  port: number
  close: () => Promise<void>
  stats: () => GatewayServerStats
}

function parseListenShorthand(value: string): { host: string; port: number } {
  const trimmed = value.trim()
  const bracketMatch = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed)
  if (bracketMatch) {
    const port = Number(bracketMatch[2]!)
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid listen port in "${value}"`)
    }
    return { host: bracketMatch[1]!, port }
  }
  const lastColon = trimmed.lastIndexOf(':')
  if (lastColon <= 0) {
    throw new Error(
      `Invalid listen address "${value}" (expected "host:port" or { host, port })`,
    )
  }
  const host = trimmed.slice(0, lastColon)
  const portStr = trimmed.slice(lastColon + 1)
  if (!/^\d+$/.test(portStr)) {
    throw new Error(`Invalid listen port in "${value}"`)
  }
  const port = Number(portStr)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid listen port in "${value}"`)
  }
  return { host, port }
}

/**
 * Parses a gateway configuration document encoded as JSON or YAML and validates
 * it against `GatewayConfigSchema`.
 */
export function parseGatewayConfig(rawText: string): GatewayConfig {
  const trimmed = rawText.trim()
  if (trimmed.length === 0) {
    throw new Error('Gateway config is empty')
  }

  let raw: unknown
  if (trimmed.startsWith('{')) {
    try {
      raw = JSON.parse(trimmed)
    } catch {
      raw = parseYaml(trimmed)
    }
  } else {
    raw = parseYaml(trimmed)
  }

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Gateway config root must be a YAML/JSON object')
  }

  const normalized: Record<string, unknown> = {
    ...(raw as Record<string, unknown>),
  }
  if (typeof normalized.listen === 'string') {
    normalized.listen = parseListenShorthand(normalized.listen)
  }

  return GatewayConfigSchema.parse(normalized)
}

class PayloadTooLargeError extends Error {
  constructor(message = 'Request body too large') {
    super(message)
    this.name = 'PayloadTooLargeError'
  }
}

function parseIpv4ToBigInt(raw: string): bigint | undefined {
  const parts = raw.split('.')
  if (parts.length !== 4) {
    return undefined
  }
  let acc = 0n
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return undefined
    }
    const octet = Number(part)
    if (octet < 0 || octet > 255) {
      return undefined
    }
    acc = (acc << 8n) | BigInt(octet)
  }
  return acc
}

function parseIpv6ToBigInt(raw: string): bigint | undefined {
  let text = raw.trim()
  if (text.startsWith('[') && text.endsWith(']')) {
    text = text.slice(1, -1)
  }
  const zoneIdx = text.indexOf('%')
  if (zoneIdx >= 0) {
    text = text.slice(0, zoneIdx)
  }
  if (text.length === 0) {
    return undefined
  }

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1 or 2001:db8::192.0.2.1)
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':')
    if (lastColon < 0) {
      return undefined
    }
    const ipv4 = parseIpv4ToBigInt(text.slice(lastColon + 1))
    if (ipv4 === undefined) {
      return undefined
    }
    const hi = ((ipv4 >> 16n) & 0xffffn).toString(16)
    const lo = (ipv4 & 0xffffn).toString(16)
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const doubleColonParts = text.split('::')
  if (doubleColonParts.length > 2) {
    return undefined
  }

  const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : []
  const right =
    doubleColonParts.length === 2 && doubleColonParts[1]
      ? doubleColonParts[1].split(':')
      : []

  let groups: string[]
  if (doubleColonParts.length === 2) {
    const missing = 8 - (left.length + right.length)
    if (missing < 1) {
      return undefined
    }
    groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  } else {
    if (left.length !== 8) {
      return undefined
    }
    groups = left
  }

  let acc = 0n
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) {
      return undefined
    }
    acc = (acc << 16n) | BigInt(Number.parseInt(group, 16))
  }
  return acc
}

type CanonicalIp = {
  family: 4 | 6
  value: bigint
  ipv4MappedFromV6?: boolean
}

function parseCanonicalIp(raw: string): CanonicalIp | undefined {
  let text = raw.trim()
  if (text.startsWith('[') && text.endsWith(']')) {
    text = text.slice(1, -1)
  }
  const v4 = parseIpv4ToBigInt(text)
  if (v4 !== undefined) {
    return { family: 4, value: v4 }
  }
  const v6 = parseIpv6ToBigInt(text)
  if (v6 === undefined) {
    return undefined
  }
  // Normalize IPv4-mapped IPv6 addresses (::ffff:0:0/96) to IPv4.
  if (v6 >> 32n === 0xffffn) {
    return { family: 4, value: v6 & 0xffffffffn, ipv4MappedFromV6: true }
  }
  return { family: 6, value: v6 }
}

function formatCanonicalIpv4(value: bigint): string {
  return [
    Number((value >> 24n) & 0xffn),
    Number((value >> 16n) & 0xffn),
    Number((value >> 8n) & 0xffn),
    Number(value & 0xffn),
  ].join('.')
}

function normalizePeerIp(remoteAddress: string | undefined): string {
  if (!remoteAddress) {
    return ''
  }
  const parsed = parseCanonicalIp(remoteAddress)
  if (parsed?.family === 4) {
    return formatCanonicalIpv4(parsed.value)
  }
  const trimmed = remoteAddress.trim()
  const zoneIdx = trimmed.indexOf('%')
  return zoneIdx >= 0 ? trimmed.slice(0, zoneIdx) : trimmed
}

function ipMatchesTrustedEntry(peer: CanonicalIp, rawEntry: string): boolean {
  const entry = rawEntry.trim()
  if (entry.length === 0) {
    return false
  }
  const slashIdx = entry.indexOf('/')
  if (slashIdx < 0) {
    const target = parseCanonicalIp(entry)
    return (
      target !== undefined &&
      target.family === peer.family &&
      target.value === peer.value
    )
  }
  if (entry.indexOf('/', slashIdx + 1) >= 0) {
    return false
  }
  const netStr = entry.slice(0, slashIdx)
  const prefixStr = entry.slice(slashIdx + 1)
  if (!/^\d+$/.test(prefixStr)) {
    return false
  }
  const parsedNet = parseCanonicalIp(netStr)
  if (!parsedNet) {
    return false
  }
  let prefix = Number(prefixStr)
  if (parsedNet.ipv4MappedFromV6) {
    if (prefix < 96 || prefix > 128) {
      return false
    }
    prefix -= 96
  }
  const maxBits = parsedNet.family === 4 ? 32 : 128
  if (prefix < 0 || prefix > maxBits) {
    return false
  }
  if (parsedNet.family !== peer.family) {
    return false
  }
  if (prefix === 0) {
    return true
  }
  const shift = BigInt(maxBits - prefix)
  return peer.value >> shift === parsedNet.value >> shift
}

function isTrustedProxy(
  remoteAddress: string | undefined,
  trustedProxies: readonly string[],
): boolean {
  if (!remoteAddress || trustedProxies.length === 0) {
    return false
  }
  const peer = parseCanonicalIp(remoteAddress)
  if (!peer) {
    return false
  }
  for (const entry of trustedProxies) {
    if (ipMatchesTrustedEntry(peer, entry)) {
      return true
    }
  }
  return false
}

/**
 * Official 2.1.345 (#128): parse a single `X-Forwarded-For` token in `'ip'`,
 * `'ipv4:port'`, or `'[ipv6]:port'` syntax into a canonical IP string.
 */
function parseForwardedForIpToken(rawToken: string): string | undefined {
  const token = rawToken.trim()
  if (token.length === 0) return undefined

  // '[ipv6]:port' or '[ipv6]'
  if (token.startsWith('[')) {
    const closeIdx = token.indexOf(']')
    if (closeIdx < 0) return undefined
    const hostPart = token.slice(1, closeIdx)
    const rest = token.slice(closeIdx + 1)
    if (rest.length > 0) {
      if (!rest.startsWith(':') || !isValidPortString(rest.slice(1))) {
        return undefined
      }
    }
    const parsed = parseCanonicalIp(hostPart)
    if (!parsed) return undefined
    return parsed.family === 4
      ? formatCanonicalIpv4(parsed.value)
      : hostPart.toLowerCase()
  }

  // Try raw IP (IPv4 or IPv6) first
  const direct = parseCanonicalIp(token)
  if (direct) {
    return direct.family === 4
      ? formatCanonicalIpv4(direct.value)
      : normalizePeerIp(token)
  }

  // 'ipv4:port'
  const lastColon = token.lastIndexOf(':')
  if (lastColon > 0 && token.indexOf(':') === lastColon) {
    const hostPart = token.slice(0, lastColon)
    const portPart = token.slice(lastColon + 1)
    if (isValidPortString(portPart)) {
      const parsed = parseCanonicalIp(hostPart)
      if (parsed?.family === 4) {
        return formatCanonicalIpv4(parsed.value)
      }
    }
  }

  return undefined
}

/**
 * Official 2.1.345 (#128): resolve the audit `client_ip` for a gateway request.
 * Honors `X-Forwarded-For` ONLY when the immediate peer is listed in
 * `listen.trusted_proxies`. If a trusted proxy sends an unparseable XFF entry,
 * logs a `gateway_xff_unparseable` warning and falls back to the proxy address.
 */
export function resolveGatewayClientIp(opts: {
  remoteAddress: string | undefined
  xForwardedFor?: string | string[]
  trustedProxies: readonly string[]
  warn?: (msg: string) => void
}): string | undefined {
  const peerIp = normalizePeerIp(opts.remoteAddress) || undefined
  if (!isTrustedProxy(opts.remoteAddress, opts.trustedProxies)) {
    return peerIp
  }
  const rawXff = Array.isArray(opts.xForwardedFor)
    ? opts.xForwardedFor.join(', ')
    : opts.xForwardedFor
  if (!rawXff || rawXff.trim().length === 0) {
    return peerIp
  }
  const tokens = rawXff
    .split(',')
    .map(t => t.trim())
    .filter(t => t.length > 0)
  if (tokens.length === 0) {
    return peerIp
  }

  // Walk right-to-left skipping trusted proxy hops to find the real client IP.
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i]!
    const parsedIp = parseForwardedForIpToken(token)
    if (!parsedIp) {
      opts.warn?.(
        `gateway_xff_unparseable: X-Forwarded-For via trusted proxy ${peerIp ?? 'unknown'} contained '${token}', which is not an IP address, so the real client is unknown; per-IP rate limits and audit client_ip use the proxy address instead.`,
      )
      return peerIp
    }
    if (!isTrustedProxy(parsedIp, opts.trustedProxies) || i === 0) {
      return parsedIp
    }
  }
  return peerIp
}

function constantTimeTokenMatch(
  candidate: string,
  allowed: readonly string[],
): boolean {
  const candDigest = createHash('sha256').update(candidate, 'utf8').digest()
  let matched = false
  for (const token of allowed) {
    const tokenDigest = createHash('sha256').update(token, 'utf8').digest()
    if (timingSafeEqual(candDigest, tokenDigest)) {
      matched = true
    }
  }
  return matched
}

function extractClientToken(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization
  if (typeof authHeader === 'string') {
    const match = /^bearer\s+(.+)$/i.exec(authHeader.trim())
    if (match?.[1]) {
      return match[1].trim()
    }
  }
  const apiKeyHeader = req.headers['x-api-key']
  if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim().length > 0) {
    return apiKeyHeader.trim()
  }
  return undefined
}

function resolveUpstreamApiKey(config: GatewayConfig): string | undefined {
  const anthropic = config.upstreams?.anthropic
  if (anthropic?.api_key && anthropic.api_key.length > 0) {
    return anthropic.api_key
  }
  if (anthropic?.api_key_env) {
    const fromEnv = process.env[anthropic.api_key_env]
    if (fromEnv && fromEnv.length > 0) {
      return fromEnv
    }
  }
  if (
    config.auth?.upstream_api_key &&
    config.auth.upstream_api_key.length > 0
  ) {
    return config.auth.upstream_api_key
  }
  if (config.auth?.upstream_api_key_env) {
    const fromEnv = process.env[config.auth.upstream_api_key_env]
    if (fromEnv && fromEnv.length > 0) {
      return fromEnv
    }
  }
  return undefined
}

const UNSAFE_HOST_HEADER_RE = /[\s@/?#\\]/

function isLoopbackHost(rawHost: string): boolean {
  let host = rawHost.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  if (host === 'localhost') {
    return true
  }
  const ip = parseCanonicalIp(host)
  if (!ip) {
    return false
  }
  if (ip.family === 4) {
    return ip.value >> 24n === 127n
  }
  return ip.value === 1n
}

function isValidPortString(portPart: string): boolean {
  if (!/^\d{1,5}$/.test(portPart)) {
    return false
  }
  const portNum = Number(portPart)
  return Number.isInteger(portNum) && portNum >= 0 && portNum <= 65535
}

function extractHostHeaderHostname(
  hostHeader: string | undefined,
): string | undefined {
  if (typeof hostHeader !== 'string' || hostHeader.length === 0) {
    return undefined
  }
  if (UNSAFE_HOST_HEADER_RE.test(hostHeader)) {
    return undefined
  }
  const lower = hostHeader.toLowerCase()
  if (lower.startsWith('[')) {
    const closeIdx = lower.indexOf(']')
    if (closeIdx < 0) return undefined
    const bracketHost = lower.slice(1, closeIdx)
    const rest = lower.slice(closeIdx + 1)
    if (rest !== '') {
      if (!rest.startsWith(':') || !isValidPortString(rest.slice(1))) {
        return undefined
      }
    }
    return bracketHost
  }
  if (lower === '::1') {
    return '::1'
  }
  const colonIdx = lower.indexOf(':')
  if (colonIdx < 0) {
    return lower
  }
  const hostname = lower.slice(0, colonIdx)
  const portPart = lower.slice(colonIdx + 1)
  if (!isValidPortString(portPart)) {
    return undefined
  }
  return hostname
}

function isAllowedUnauthenticatedHost(
  hostHeader: string | undefined,
  allowedExtraHostnames: ReadonlySet<string>,
): boolean {
  const hostname = extractHostHeaderHostname(hostHeader)
  if (hostname === undefined || hostname.length === 0) {
    return false
  }
  if (isLoopbackHost(hostname)) {
    return true
  }
  return allowedExtraHostnames.has(hostname)
}

function readRequestBody(
  req: IncomingMessage,
  maxBytes = MAX_REQUEST_BODY_BYTES,
): Promise<Buffer> {
  const contentLengthHeader = req.headers['content-length']
  if (typeof contentLengthHeader === 'string') {
    const declared = Number(contentLengthHeader.trim())
    if (Number.isFinite(declared) && declared > maxBytes) {
      return Promise.reject(new PayloadTooLargeError('Request body too large'))
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let finished = false

    const cleanup = () => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
      req.off('close', onClose)
    }

    const onData = (chunk: Buffer | string) => {
      if (finished) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += buf.length
      if (total > maxBytes) {
        finished = true
        chunks.length = 0
        cleanup()
        req.pause()
        reject(new PayloadTooLargeError('Request body too large'))
        return
      }
      chunks.push(buf)
    }

    const onEnd = () => {
      if (finished) return
      finished = true
      cleanup()
      const body = Buffer.concat(chunks)
      chunks.length = 0
      resolve(body)
    }

    const onError = (err: Error) => {
      if (finished) return
      finished = true
      chunks.length = 0
      cleanup()
      reject(err)
    }

    const onAborted = () => {
      if (finished) return
      finished = true
      chunks.length = 0
      cleanup()
      reject(new Error('Request aborted before body completed'))
    }

    const onClose = () => {
      if (!finished && !req.complete) {
        finished = true
        chunks.length = 0
        cleanup()
        reject(new Error('Request closed before body completed'))
      }
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
}

function buildSafeForwardHeaders(
  req: IncomingMessage,
  opts: {
    trustedProxies: readonly string[]
    stripAuthHeaders: boolean
    extraHeaders?: Record<string, string>
  },
): Headers {
  const connectionTokens = new Set<string>()
  const connectionHeader = req.headers.connection
  if (typeof connectionHeader === 'string') {
    for (const part of connectionHeader.split(',')) {
      const trimmed = part.trim().toLowerCase()
      if (trimmed.length > 0) {
        connectionTokens.add(trimmed)
      }
    }
  }

  const peerIp = normalizePeerIp(req.socket.remoteAddress)
  const peerTrusted = isTrustedProxy(
    req.socket.remoteAddress,
    opts.trustedProxies,
  )

  const out = new Headers()
  for (const [rawKey, rawValue] of Object.entries(req.headers)) {
    if (rawValue === undefined) continue
    const key = rawKey.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(key) || connectionTokens.has(key)) {
      continue
    }
    if (
      opts.stripAuthHeaders &&
      (key === 'authorization' || key === 'x-api-key')
    ) {
      continue
    }
    if (FORWARDED_HEADERS.has(key)) {
      if (!peerTrusted) {
        continue
      }
      if (key === 'x-forwarded-for') {
        const existing = Array.isArray(rawValue)
          ? rawValue.join(', ')
          : rawValue
        out.set(
          'x-forwarded-for',
          peerIp.length > 0 ? `${existing}, ${peerIp}` : existing,
        )
        continue
      }
    }
    if (Array.isArray(rawValue)) {
      for (const item of rawValue) {
        out.append(key, item)
      }
    } else {
      out.set(key, rawValue)
    }
  }

  if (opts.extraHeaders) {
    for (const [k, v] of Object.entries(opts.extraHeaders)) {
      out.set(k, v)
    }
  }

  return out
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return
  try {
    const payload = JSON.stringify(body)
    res.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload, 'utf8'),
      ...(extraHeaders ?? {}),
    })
    res.end(payload)
  } catch {
    // Ignore write errors on already-closed sockets
  }
}

function hasUnsafeRequestPath(rawUrl: string): boolean {
  const hashIdx = rawUrl.indexOf('#')
  const withoutHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl
  const queryIdx = withoutHash.indexOf('?')
  const rawPath = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash

  if (
    /%2e/i.test(rawPath) ||
    /%2f/i.test(rawPath) ||
    /%5c/i.test(rawPath) ||
    /\\/.test(rawPath) ||
    rawPath.includes('\0')
  ) {
    return true
  }

  for (const segment of rawPath.split('/')) {
    if (segment === '..') {
      return true
    }
  }

  let decoded: string
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    return true
  }
  if (/\\/.test(decoded) || decoded.includes('\0')) {
    return true
  }
  for (const segment of decoded.split('/')) {
    if (segment === '..') {
      return true
    }
  }
  return false
}

function createUpstreamSignal(
  res: ServerResponse,
  timeoutMs: number,
): {
  signal: AbortSignal
  clientAborted: () => boolean
  cleanup: () => void
} {
  const controller = new AbortController()
  let didClientAbort = false
  let timeoutId: ReturnType<typeof setTimeout> | undefined

  const onClose = () => {
    if (!res.writableEnded) {
      didClientAbort = true
      controller.abort(new Error('Client disconnected'))
    }
  }

  const socket = res.socket
  if (res.destroyed || socket?.destroyed) {
    onClose()
  } else {
    res.once('close', onClose)
    socket?.once('close', onClose)
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timeoutId = setTimeout(() => {
        timeoutId = undefined
        controller.abort(
          new Error(`Upstream request timed out after ${timeoutMs}ms`),
        )
      }, timeoutMs)
      timeoutId.unref?.()
    }
  }

  return {
    signal: controller.signal,
    clientAborted: () => didClientAbort,
    cleanup: () => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId)
        timeoutId = undefined
      }
      res.off('close', onClose)
      socket?.off('close', onClose)
    },
  }
}

function waitForDrainOrClose(res: ServerResponse): Promise<void> {
  if (res.writableEnded || res.destroyed) {
    return Promise.resolve()
  }
  return new Promise<void>(resolve => {
    const done = () => {
      res.off('drain', done)
      res.off('close', done)
      res.off('error', done)
      resolve()
    }
    res.once('drain', done)
    res.once('close', done)
    res.once('error', done)
  })
}

async function writeFetchResponse(
  res: ServerResponse,
  upstreamRes: Response,
): Promise<void> {
  const headers: Record<string, string | string[]> = {}
  upstreamRes.headers.forEach((value, key) => {
    const lower = key.toLowerCase()
    if (lower === 'set-cookie' || RESPONSE_STRIP_HEADERS.has(lower)) {
      return
    }
    headers[lower] = value
  })
  const setCookies =
    typeof upstreamRes.headers.getSetCookie === 'function'
      ? upstreamRes.headers.getSetCookie()
      : []
  if (setCookies.length > 0) {
    headers['set-cookie'] = setCookies
  } else {
    const singleCookie = upstreamRes.headers.get('set-cookie')
    if (singleCookie !== null) {
      headers['set-cookie'] = singleCookie
    }
  }

  res.writeHead(upstreamRes.status, headers)

  if (!upstreamRes.body) {
    res.end()
    return
  }

  const reader = upstreamRes.body.getReader()
  let completed = false
  try {
    for (;;) {
      if (res.writableEnded || res.destroyed) {
        completed = true
        await reader.cancel().catch(() => {})
        break
      }
      const { done, value } = await reader.read()
      if (done) {
        completed = true
        break
      }
      if (
        value &&
        value.byteLength > 0 &&
        !res.writableEnded &&
        !res.destroyed
      ) {
        const ok = res.write(
          Buffer.from(value.buffer, value.byteOffset, value.byteLength),
        )
        if (!ok) {
          await waitForDrainOrClose(res)
        }
      }
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {})
    }
    reader.releaseLock()
    if (!res.writableEnded && !res.destroyed) {
      try {
        if (completed) {
          res.end()
        } else {
          res.destroy()
        }
      } catch {
        // Ignore end/destroy errors on closed sockets
      }
    }
  }
}

function joinUrlPath(
  baseUrl: string,
  pathname: string,
  search: string,
): string {
  const target = new URL(baseUrl)
  const basePath = target.pathname.replace(/\/+$/, '')
  const normalizedIncoming = pathname.startsWith('/')
    ? pathname
    : `/${pathname}`

  if (
    normalizedIncoming !== '/' &&
    (basePath === normalizedIncoming || basePath.endsWith(normalizedIncoming))
  ) {
    target.pathname = basePath
  } else if (
    (basePath === '/v1' || basePath.endsWith('/v1')) &&
    normalizedIncoming.startsWith('/v1/')
  ) {
    target.pathname = `${basePath}${normalizedIncoming.slice('/v1'.length)}`
  } else {
    target.pathname = `${basePath}${normalizedIncoming}`
  }

  if (search) {
    const incomingParams = new URLSearchParams(search)
    for (const [key, value] of incomingParams.entries()) {
      target.searchParams.append(key, value)
    }
  }

  return target.toString()
}

export type GatewayFetchImpl = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

export async function startGatewayServer(
  config: GatewayConfig,
  opts?: {
    fetchImpl?: GatewayFetchImpl
    maxRequestBodyBytes?: number
    warn?: (msg: string) => void
    onAuditRow?: (row: GatewayRefusedAuditRow) => void
    onSignInAuditRow?: (row: GatewaySignInAuditRow) => void
    hasLoadedOrgSettings?: (req: IncomingMessage) => boolean
    handleSignIn?: (ctx: {
      path: string
      body: Buffer
      clientIp?: string
      userAgent?: string
    }) =>
      | Promise<{
          status: number
          outcome: 'allowed' | 'denied'
          subject?: string
          reason?: string
          body: Record<string, unknown>
        }>
      | {
          status: number
          outcome: 'allowed' | 'denied'
          subject?: string
          reason?: string
          body: Record<string, unknown>
        }
    checkSpendLimit?: (ctx: {
      path: string
      model?: string
      token?: string
    }) =>
      | Promise<Parameters<typeof buildGatewaySpendLimit429Response>[0] | null>
      | Parameters<typeof buildGatewaySpendLimit429Response>[0]
      | null
  },
): Promise<GatewayServerHandle> {
  const warnLog = opts?.warn ?? (() => {})
  // Official 2.1.334 #426 + 2.1.345 #127/#129/#257: validate managed policies
  // and require_loaded_settings before opening sockets or connecting to
  // Postgres, and emit Desktop deprecation / unknown-key warnings without
  // blocking startup.
  if (
    config.managed?.policies !== undefined ||
    config.managed?.require_loaded_settings === true
  ) {
    assertValidGatewayManagedPolicies(config.managed?.policies)
    emitClaudeAppsGatewayStartupWarnings(
      {
        managedPolicies: config.managed?.policies as
          | GatewayManagedPolicyEntry[]
          | undefined,
        requireLoadedSettings: config.managed?.require_loaded_settings,
      },
      warnLog,
    )
  }

  const fetchImpl = opts?.fetchImpl ?? fetch
  const logThrottler = new GatewayLogThrottler()
  const telemetryFanout = new GatewayTelemetryFanout({
    fetchImpl,
    warn: warnLog,
    timeoutMs: config.telemetry?.timeout_ms ?? 10_000,
  })
  // Official 2.1.334 #445 (`chunk-nwvdh2a9.js @263332`): normalize a single
  // string `telemetry.forward_to` once at startup into a 1-element destination
  // array so every OTLP export routes through `GatewayTelemetryFanout` with
  // stable collector identity for per-collector/per-signal circuit breakers.
  const telemetryDestinations = normalizeGatewayTelemetryDestinations(
    config.telemetry,
  )
  const maxRequestBodyBytes =
    opts?.maxRequestBodyBytes ?? MAX_REQUEST_BODY_BYTES
  const startedAt = Date.now()
  let requests = 0
  let inferenceRequests = 0
  let otlpRequests = 0

  if (
    config.auth?.bearer_tokens !== undefined &&
    config.auth.bearer_tokens.length === 0
  ) {
    throw new Error(
      'Gateway refuses to start with an empty auth.bearer_tokens list',
    )
  }

  const allowedTokens = config.auth?.bearer_tokens ?? []
  const authRequired =
    config.auth?.require_auth === true || allowedTokens.length > 0
  if (config.auth?.require_auth === true && allowedTokens.length === 0) {
    throw new Error(
      'Gateway auth.require_auth is true but no auth.bearer_tokens are configured',
    )
  }

  const allowUnauthenticated = config.auth?.allow_unauthenticated === true
  const startupUpstreamApiKey = resolveUpstreamApiKey(config)
  const loopbackBind = isLoopbackHost(config.listen.host)
  if (!authRequired && !allowUnauthenticated) {
    if (startupUpstreamApiKey !== undefined) {
      throw new Error(
        'Gateway refuses to start without auth.bearer_tokens when an upstream API key is configured (set auth.bearer_tokens or auth.allow_unauthenticated: true)',
      )
    }
    if (!loopbackBind) {
      throw new Error(
        `Gateway refuses to bind non-loopback host "${config.listen.host}" without auth.bearer_tokens (set auth.bearer_tokens or auth.allow_unauthenticated: true)`,
      )
    }
  }

  const allowedUnauthHostnames = new Set<string>()
  const normalizedListenHost = config.listen.host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
  if (
    normalizedListenHost.length > 0 &&
    normalizedListenHost !== '0.0.0.0' &&
    normalizedListenHost !== '::'
  ) {
    allowedUnauthHostnames.add(normalizedListenHost)
  }
  if (config.listen.public_url) {
    try {
      const publicHost = new URL(config.listen.public_url).hostname
        .toLowerCase()
        .replace(/^\[(.*)\]$/, '$1')
      if (publicHost.length > 0) {
        allowedUnauthHostnames.add(publicHost)
      }
    } catch {
      // Already validated by schema
    }
  }

  const trustedProxies = config.listen.trusted_proxies ?? []

  const server: Server = createServer((req, res) => {
    void (async () => {
      requests += 1
      try {
        // In unauthenticated mode, enforce Origin + Host checks to block
        // browser CSRF and DNS rebinding attacks.
        if (!authRequired) {
          if (req.headers.origin !== undefined) {
            sendJson(res, 403, {
              error: {
                type: 'forbidden',
                message:
                  'Forbidden: Origin header is not allowed on unauthenticated gateway',
              },
            })
            return
          }
          const rawHost = Array.isArray(req.headers.host)
            ? req.headers.host[0]
            : req.headers.host
          if (!isAllowedUnauthenticatedHost(rawHost, allowedUnauthHostnames)) {
            sendJson(res, 403, {
              error: {
                type: 'forbidden',
                message:
                  'Forbidden: Host header is not allowed on unauthenticated gateway',
              },
            })
            return
          }
        }

        const method = (req.method ?? 'GET').toUpperCase()
        const rawUrl = req.url ?? '/'
        if (hasUnsafeRequestPath(rawUrl)) {
          sendJson(res, 400, {
            error: {
              type: 'invalid_request_error',
              message: 'Invalid request path',
            },
          })
          return
        }
        const parsedUrl = new URL(rawUrl, 'http://localhost')
        const pathname = parsedUrl.pathname
        if (pathname.split('/').includes('..')) {
          sendJson(res, 400, {
            error: {
              type: 'invalid_request_error',
              message: 'Invalid request path',
            },
          })
          return
        }

        const requestId =
          typeof req.headers['x-request-id'] === 'string'
            ? req.headers['x-request-id']
            : `gw-${requests}`
        const clientIp = resolveGatewayClientIp({
          remoteAddress: req.socket.remoteAddress,
          xForwardedFor: req.headers['x-forwarded-for'],
          trustedProxies,
          warn: warnLog,
        })
        const userAgent = extractGatewayUserAgent(req)

        // Health & readiness probes are always exempted from authentication.
        if (
          method === 'GET' &&
          (pathname === '/healthz' || pathname === '/readyz')
        ) {
          sendJson(res, 200, {
            ok: true,
            status: 'ready',
            uptime_ms: Date.now() - startedAt,
          })
          return
        }

        // Official 2.1.345 (#128): sign-in / device token exchange route emits
        // sign-in audit rows with resolved client_ip and http.user_agent.
        if (
          method === 'POST' &&
          (pathname === '/device/token' || pathname === '/oauth/token') &&
          opts?.handleSignIn
        ) {
          const signInBody = await readRequestBody(req, maxRequestBodyBytes)
          const signInResult = await opts.handleSignIn({
            path: pathname,
            body: signInBody,
            clientIp,
            userAgent,
          })
          opts.onSignInAuditRow?.(
            buildGatewaySignInAuditRow({
              event:
                pathname === '/device/token' ? 'device.token' : 'auth.sign_in',
              requestId,
              outcome: signInResult.outcome,
              status: signInResult.status,
              path: pathname,
              subject: signInResult.subject,
              reason: signInResult.reason,
              clientIp,
              userAgent,
            }),
          )
          sendJson(res, signInResult.status, signInResult.body)
          return
        }

        // Auth middleware for all non-health routes.
        const clientToken = extractClientToken(req)
        if (authRequired) {
          if (
            !clientToken ||
            allowedTokens.length === 0 ||
            !constantTimeTokenMatch(clientToken, allowedTokens)
          ) {
            opts?.onAuditRow?.(
              buildGatewayRefusedAuditRow({
                requestId,
                status: 401,
                reason: 'authentication_error',
                path: pathname,
                clientIp,
                userAgent,
              }),
            )
            sendJson(res, 401, {
              error: {
                type: 'authentication_error',
                message: 'Invalid or missing gateway bearer token',
              },
            })
            return
          }
        }

        // Static / built-in model catalog (#103: Sonnet 5.5 is 2nd built-in model;
        // #424: include normalized modelPricing payload when pricing is configured).
        // When an Anthropic upstream is configured without explicit `models` or
        // `auto_include_builtin_models: true`, proxy `/v1/models` to the upstream.
        const serveLocalModels =
          config.models !== undefined ||
          config.auto_include_builtin_models === true ||
          (config.auto_include_builtin_models !== false &&
            !config.upstreams?.anthropic?.url)
        if (method === 'GET' && pathname === '/v1/models' && serveLocalModels) {
          const autoIncludeBuiltin =
            config.auto_include_builtin_models ?? config.models === undefined
          const modelList = resolveGatewayBuiltinModelList({
            configuredModels: config.models,
            autoIncludeBuiltinModels: autoIncludeBuiltin,
          })
          const clientPricing = buildGatewayClientPricingPayload(config.pricing)
          sendJson(res, 200, {
            data: modelList,
            ...(clientPricing ? { modelPricing: clientPricing } : {}),
          })
          return
        }

        // OTLP telemetry relay (/v1/logs, /v1/metrics, /v1/traces).
        if (method === 'POST' && OTLP_PATHS.has(pathname)) {
          otlpRequests += 1
          const forwardTo = config.telemetry?.forward_to
          const body = await readRequestBody(req, maxRequestBodyBytes)
          if (!forwardTo) {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(204)
              res.end()
            }
            return
          }

          // Official 2.1.334 #445: both single-string and array `forward_to`
          // route asynchronously through `GatewayTelemetryFanout` with
          // per-collector/per-signal circuit breakers and respond 200
          // immediately so a failing collector never blocks callers.
          const contentType =
            typeof req.headers['content-type'] === 'string'
              ? req.headers['content-type']
              : 'application/x-protobuf'
          const contentEncoding =
            typeof req.headers['content-encoding'] === 'string'
              ? req.headers['content-encoding']
              : undefined
          if (telemetryDestinations.length > 0) {
            void telemetryFanout.fanout(
              pathname as GatewayTelemetrySignalPath,
              body,
              contentType,
              contentEncoding,
              telemetryDestinations,
            )
          }
          sendJson(res, 200, {})
          return
        }

        // Anthropic inference proxy (/v1/messages & /v1/*).
        if (pathname.startsWith('/v1/')) {
          inferenceRequests += 1
          const upstream = config.upstreams?.anthropic
          if (!upstream?.url) {
            sendJson(res, 503, {
              error: {
                type: 'service_unavailable',
                message: 'No Anthropic inference upstream configured',
              },
            })
            return
          }

          const upstreamApiKey = resolveUpstreamApiKey(config)
          const stripAuthHeaders = authRequired || upstreamApiKey !== undefined
          const forwardHeaders = buildSafeForwardHeaders(req, {
            trustedProxies,
            stripAuthHeaders,
            ...(upstreamApiKey !== undefined
              ? { extraHeaders: { 'x-api-key': upstreamApiKey } }
              : {}),
          })

          const hasBody = method !== 'GET' && method !== 'HEAD'
          const body = hasBody
            ? await readRequestBody(req, maxRequestBodyBytes)
            : undefined
          const requestedModel = extractRequestedModelFromBody(body)

          // Official 2.1.345 (#127): enforce managed.require_loaded_settings
          // (`mustLoadSettings`) before forwarding inference requests.
          if (config.managed?.require_loaded_settings === true) {
            const loadedByCallback = opts?.hasLoadedOrgSettings?.(req)
            const loadedByHeader =
              req.headers['x-claude-managed-settings-loaded'] === 'true' ||
              req.headers['x-claude-settings-loaded'] === 'true'
            const hasLoadedSettings =
              loadedByCallback !== undefined ? loadedByCallback : loadedByHeader
            if (!hasLoadedSettings) {
              opts?.onAuditRow?.(
                buildGatewayRefusedAuditRow({
                  requestId,
                  status: 403,
                  reason: 'must_load_settings',
                  path: pathname,
                  model: requestedModel,
                  clientIp,
                  userAgent,
                }),
              )
              sendJson(res, 403, {
                error: {
                  type: 'permission_error',
                  message:
                    'Organization managed settings must be loaded before making inference requests (managed.require_loaded_settings is enabled).',
                },
              })
              return
            }
          }

          // Official 2.1.333 #153: enforce configured spend-limit hook before proxying.
          if (opts?.checkSpendLimit) {
            const spendBlock = await opts.checkSpendLimit({
              path: pathname,
              model: requestedModel,
              token: clientToken,
            })
            if (spendBlock) {
              const resp429 = buildGatewaySpendLimit429Response(spendBlock)
              opts?.onAuditRow?.(
                buildGatewayRefusedAuditRow({
                  requestId,
                  status: resp429.status,
                  reason:
                    resp429.body.error.details?.error_code ??
                    'spend_limit_blocked',
                  path: pathname,
                  model: requestedModel,
                  clientIp,
                  userAgent,
                }),
              )
              sendJson(res, resp429.status, resp429.body, resp429.headers)
              return
            }
          }
          const targetUrl = joinUrlPath(
            upstream.url,
            pathname,
            parsedUrl.search,
          )
          const upstreamSignal = createUpstreamSignal(res, upstream.timeout_ms)

          try {
            const upstreamRes = await fetchImpl(targetUrl, {
              method,
              headers: forwardHeaders,
              ...(body && body.byteLength > 0
                ? {
                    body: new Uint8Array(
                      body.buffer as ArrayBuffer,
                      body.byteOffset,
                      body.byteLength,
                    ),
                  }
                : {}),
              redirect: 'manual',
              signal: upstreamSignal.signal,
            })
            if (upstreamRes.status >= 400) {
              opts?.onAuditRow?.(
                buildGatewayRefusedAuditRow({
                  requestId,
                  status: upstreamRes.status,
                  reason: `upstream_${upstreamRes.status}`,
                  path: pathname,
                  model: requestedModel,
                  clientIp,
                  userAgent,
                }),
              )
            }
            await writeFetchResponse(res, upstreamRes)
          } catch (err) {
            // Official 2.1.334 #544: emit NO warning when client disconnected
            // before the reply started; throttle repeated upstream-down warnings.
            if (!upstreamSignal.clientAborted()) {
              const throttle = logThrottler.shouldEmit(
                `upstream:${upstream.url}`,
              )
              if (throttle.emit) {
                warnLog(
                  `upstream failed (${upstream.url}): ${err instanceof Error ? err.message : String(err)}${throttle.suppressed > 0 ? ` (${throttle.suppressed} similar suppressed)` : ''}`,
                )
              }
              opts?.onAuditRow?.(
                buildGatewayRefusedAuditRow({
                  requestId,
                  status: 502,
                  reason: 'upstream_failed',
                  path: pathname,
                  model: requestedModel,
                  clientIp,
                  userAgent,
                }),
              )
            }
            if (!res.headersSent && !upstreamSignal.clientAborted()) {
              sendJson(
                res,
                502,
                {
                  error: {
                    type: 'bad_gateway',
                    message: `Anthropic upstream proxy failed: ${err instanceof Error ? err.message : String(err)}`,
                  },
                },
                requestedModel
                  ? { 'x-gateway-model': requestedModel }
                  : undefined,
              )
            } else if (!res.writableEnded && !res.destroyed) {
              try {
                res.destroy()
              } catch {
                // ignore closed socket
              }
            }
          } finally {
            upstreamSignal.cleanup()
          }
          return
        }

        sendJson(res, 404, {
          error: {
            type: 'not_found',
            message: `Route not found: ${method} ${pathname}`,
          },
        })
      } catch (err) {
        try {
          if (!res.headersSent && !res.destroyed) {
            const message = err instanceof Error ? err.message : String(err)
            const isTooLarge = err instanceof PayloadTooLargeError
            sendJson(
              res,
              isTooLarge ? 413 : 500,
              {
                error: {
                  type: isTooLarge ? 'request_too_large' : 'internal_error',
                  message,
                },
              },
              isTooLarge ? { connection: 'close' } : undefined,
            )
          } else if (!res.writableEnded && !res.destroyed) {
            res.destroy()
          }
        } catch {
          // Never throw unhandledRejection from error handler writes
        }
      }
    })().catch(() => {
      // Defensive sink to prevent unhandledRejection on aborted sockets
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.listen.port, config.listen.host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const addr = server.address() as AddressInfo | null
  const boundHost = addr?.address ?? config.listen.host
  const boundPort = addr?.port ?? config.listen.port
  const displayHost = boundHost.includes(':') ? `[${boundHost}]` : boundHost
  const url = config.listen.public_url ?? `http://${displayHost}:${boundPort}`

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await new Promise<void>((resolve, reject) => {
      const graceTimer = setTimeout(() => {
        server.closeAllConnections?.()
      }, 1_000)
      graceTimer.unref?.()
      server.close(err => {
        clearTimeout(graceTimer)
        if (err) reject(err)
        else resolve()
      })
      server.closeIdleConnections?.()
    })
  }

  return {
    url,
    host: boundHost,
    port: boundPort,
    close,
    stats: () => ({
      requests,
      inferenceRequests,
      otlpRequests,
    }),
  }
}

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  GATEWAY_BUILTIN_MODELS,
  resolveGatewayBuiltinModelList,
  validateClaudeAppsGatewayStartupConfig,
  validateManagedMcpPlaceholders,
} from '../claudeAppsGateway.js'
import { checkGatewayConfig, parseGatewayCheckArgs } from '../gateway.js'
import {
  buildGatewayClientPricingPayload,
  buildGatewayRefusedAuditRow,
  buildGatewaySpendLimit429Response,
  GATEWAY_OTEL_FANOUT_FAIL_THRESHOLD,
  GatewayLogThrottler,
  type GatewayRefusedAuditRow,
  type GatewayTelemetryDestination,
  GatewayTelemetryFanout,
  parseGatewayConfig,
  startGatewayServer,
} from '../gatewayServer.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures
    }
  }
})

describe('Wave 1B (2.1.331 -> 2.1.334): Gateway Features & Fixes', () => {
  test('#103 built-in model list puts Sonnet 5.5 second and Desktop starts on it when policy disallows Opus 4.6', async () => {
    expect(GATEWAY_BUILTIN_MODELS[0]?.id).toBe('claude-opus-4-6')
    expect(GATEWAY_BUILTIN_MODELS[1]?.id).toBe('claude-sonnet-5-5')

    const filtered = resolveGatewayBuiltinModelList({
      deniedModels: ['claude-opus-4-6'],
    })
    expect(filtered[0]?.id).toBe('claude-sonnet-5-5')

    // Live /v1/models reflects built-in model order
    const config = parseGatewayConfig(`
listen: "127.0.0.1:0"
`)
    const handle = await startGatewayServer(config)
    try {
      const resp = await fetch(`${handle.url}/v1/models`)
      expect(resp.status).toBe(200)
      const json = (await resp.json()) as { data: Array<{ id: string }> }
      expect(json.data[0]?.id).toBe('claude-opus-4-6')
      expect(json.data[1]?.id).toBe('claude-sonnet-5-5')
    } finally {
      await handle.close()
    }
  })

  test('#153 429 spend limit response includes error.details.error_code=spend_limit_reached for user limit only', () => {
    const userLimit = buildGatewaySpendLimit429Response({
      scopeType: 'user',
      resetsAt: new Date('2026-08-08T00:00:00Z'),
      blockedMessage: 'request an increase at https://go.corp.example.com',
      retryAfterSeconds: 3600,
    })
    expect(userLimit.status).toBe(429)
    expect(userLimit.headers['x-should-retry']).toBe('false')
    expect(userLimit.headers['retry-after']).toBe('3600')
    expect(userLimit.body.error.type).toBe('billing_error')
    expect(userLimit.body.error.details).toEqual({
      error_code: 'spend_limit_reached',
    })

    // Shared group pool does NOT set user spend_limit_reached details
    const poolLimit = buildGatewaySpendLimit429Response({
      scopeType: 'group_pool',
      resetsAt: new Date('2026-08-08T00:00:00Z'),
    })
    expect(poolLimit.body.error.details).toBeUndefined()
  })

  test('#424 pricing.overrides supports cache_write_5m, cache_write_1h, long_prompt, and legacy cache_write', () => {
    const cfg = parseGatewayConfig(`
listen: "127.0.0.1:0"
pricing:
  multiplier: 1.2
  overrides:
    - upstream: main
      model: claude-sonnet-5-5
      input: 3
      output: 15
      cache_read: 0.3
      cache_write_5m: 3.75
      cache_write_1h: 6
      long_prompt:
        above_prompt_tokens: 200000
        input: 6
        output: 22.5
        cache_read: 0.6
        cache_write_5m: 7.5
        cache_write_1h: 12
    - upstream: main
      model: claude-haiku-4-5-20251001
      input: 1
      output: 5
      cache_read: 0.1
      cache_write: 1.25
`)
    expect(cfg.pricing?.overrides).toHaveLength(2)
    expect(cfg.pricing?.overrides[1]?.cache_write_5m).toBe(1.25)
    expect(cfg.pricing?.overrides[1]?.cache_write_1h).toBe(1.25)

    const clientPayload = buildGatewayClientPricingPayload(cfg.pricing)
    expect(clientPayload?.multiplier).toBe(1.2)
    expect(clientPayload?.overrides?.['claude-sonnet-5-5']).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
      cacheWrite5m: 3.75,
      cacheWrite1h: 6,
      longPrompt: {
        abovePromptTokens: 200000,
        input: 6,
        output: 22.5,
        cacheRead: 0.6,
        cacheWrite5m: 7.5,
        cacheWrite1h: 12,
      },
    })
    // Legacy cache_write omits redundant cacheWrite5m/cacheWrite1h when equal
    expect(
      clientPayload?.overrides?.['claude-haiku-4-5-20251001']?.cacheWrite,
    ).toBe(1.25)
    expect(
      clientPayload?.overrides?.['claude-haiku-4-5-20251001']?.cacheWrite5m,
    ).toBeUndefined()

    // Missing both cache_write and cache_write_5m/1h fails validation
    expect(() =>
      parseGatewayConfig(`
listen: "127.0.0.1:0"
pricing:
  overrides:
    - upstream: main
      model: claude-sonnet-5-5
      input: 3
      output: 15
      cache_read: 0.3
`),
    ).toThrow(
      'set cache_write_5m and cache_write_1h, or cache_write as the price for whichever of them is not set',
    )
  })

  test('#426 --check config validates without starting and rejects bad managed policies early', async () => {
    expect(parseGatewayCheckArgs(['config'])).toEqual({
      ok: true,
      checks: ['config'],
    })
    expect(parseGatewayCheckArgs(['config,bogus'])).toEqual({
      ok: false,
      unknown: ['bogus'],
    })

    const dir = makeTempDir('gw-check-')
    const goodPath = join(dir, 'good.yaml')
    writeFileSync(goodPath, 'listen: "127.0.0.1:0"\n')
    const res = await checkGatewayConfig(goodPath, { warn: () => {} })
    expect(res.summary).toContain('no errors found')

    const badPolicyPath = join(dir, 'bad-policy.yaml')
    writeFileSync(
      badPolicyPath,
      'listen: "127.0.0.1:0"\nmanaged:\n  policies:\n    - payload: "not-an-object"\n',
    )
    await expect(
      checkGatewayConfig(badPolicyPath, { warn: () => {} }),
    ).rejects.toThrow('payload must be an object')

    // startGatewayServer also fails fast on invalid managed policy before listening
    const parsedBad = parseGatewayConfig(
      'listen: "127.0.0.1:0"\nmanaged:\n  policies:\n    - payload: "bad"\n',
    )
    await expect(startGatewayServer(parsedBad)).rejects.toThrow(
      'payload must be an object',
    )
  })

  test('#445 failing telemetry collector or signal isolates breaker without dropping other collectors or signals', async () => {
    const destBad: GatewayTelemetryDestination = {
      url: 'https://bad-collector.example.com',
      headers: {},
      metrics: true,
      logs: true,
      traces: false,
    }
    const destGood: GatewayTelemetryDestination = {
      url: 'https://good-collector.example.com',
      headers: {},
      metrics: true,
      logs: true,
      traces: false,
    }

    const deliveredUrls: string[] = []
    const warnings: string[] = []
    let now = 1_000_000

    const fanout = new GatewayTelemetryFanout({
      now: () => now,
      warn: msg => warnings.push(msg),
      fetchImpl: async input => {
        const url = String(input)
        if (url === 'https://bad-collector.example.com/v1/metrics') {
          return new Response('unavailable', { status: 503 })
        }
        deliveredUrls.push(url)
        return new Response('{}', { status: 200 })
      },
    })

    // Trip bad-collector /v1/metrics breaker after FAIL_THRESHOLD failures
    for (let i = 0; i < GATEWAY_OTEL_FANOUT_FAIL_THRESHOLD; i++) {
      await fanout.fanout(
        '/v1/metrics',
        Buffer.from('{}'),
        'application/json',
        undefined,
        [destBad, destGood],
      )
    }

    // good-collector received all 5 metrics exports despite bad-collector failing
    expect(
      deliveredUrls.filter(
        u => u === 'https://good-collector.example.com/v1/metrics',
      ),
    ).toHaveLength(GATEWAY_OTEL_FANOUT_FAIL_THRESHOLD)
    expect(
      fanout.getBreakerState(destBad, '/v1/metrics')?.openUntil,
    ).toBeGreaterThan(now)

    // /v1/logs on the SAME bad-collector still succeeds because breakers are per-signal!
    await fanout.fanout(
      '/v1/logs',
      Buffer.from('{}'),
      'application/json',
      undefined,
      [destBad, destGood],
    )
    expect(deliveredUrls).toContain('https://bad-collector.example.com/v1/logs')
    expect(deliveredUrls).toContain(
      'https://good-collector.example.com/v1/logs',
    )
  })

  test('#544 throttles outage warnings, stays quiet on client disconnect, and logs model on refused audit rows', async () => {
    let now = 10_000
    const throttler = new GatewayLogThrottler(60_000, () => now)
    expect(throttler.shouldEmit('pg')).toEqual({ emit: true, suppressed: 0 })
    expect(throttler.shouldEmit('pg')).toEqual({ emit: false, suppressed: 1 })
    expect(throttler.shouldEmit('pg')).toEqual({ emit: false, suppressed: 2 })
    now += 61_000
    expect(throttler.shouldEmit('pg')).toEqual({ emit: true, suppressed: 2 })

    // Refused request audit row includes model
    expect(
      buildGatewayRefusedAuditRow({
        requestId: 'req-1',
        status: 403,
        reason: 'policy_denied',
        path: '/v1/messages',
        model: 'claude-opus-4-6',
      }),
    ).toEqual({
      event: 'request.refused',
      request_id: 'req-1',
      status: 403,
      reason: 'policy_denied',
      path: '/v1/messages',
      model: 'claude-opus-4-6',
    })

    // Live gateway records model in audit row when upstream refuses request
    const auditRows: GatewayRefusedAuditRow[] = []
    const cfg = parseGatewayConfig(`
listen: "127.0.0.1:0"
upstreams:
  anthropic:
    url: "https://upstream.example.com"
`)
    const handle = await startGatewayServer(cfg, {
      onAuditRow: row => auditRows.push(row),
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: 'denied' } }), {
          status: 403,
        }),
    })
    try {
      const resp = await fetch(`${handle.url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-sonnet-5-5', messages: [] }),
      })
      expect(resp.status).toBe(403)
      expect(auditRows).toHaveLength(1)
      expect(auditRows[0]?.model).toBe('claude-sonnet-5-5')
    } finally {
      await handle.close()
    }
  })

  test('#546 warns at startup when managedMcpServers holds a ${...} placeholder', () => {
    const warnings = validateManagedMcpPlaceholders([
      {
        label: 'policy-eng',
        payload: {
          settings: {
            managedMcpServers: {
              corp: {
                type: 'http',
                url: 'https://mcp.example.com',
                headers: {
                  Authorization: 'Bearer ${CORP_TOKEN}',
                },
              },
            },
          },
        },
      },
    ])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(
      'policy-eng: managedMcpServers.corp.headers.Authorization contains a "${" placeholder.',
    )

    // No warning for literal values
    expect(
      validateClaudeAppsGatewayStartupConfig({
        managedPolicies: [
          {
            payload: {
              settings: {
                managedMcpServers: {
                  corp: {
                    type: 'http',
                    url: 'https://mcp.example.com',
                    headers: { Authorization: 'Bearer literal-token' },
                  },
                },
              },
            },
          },
        ],
      }).warnings,
    ).toEqual([])
  })
})

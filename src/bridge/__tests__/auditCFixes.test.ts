import axios from 'axios'
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test'
import { lstatSync, readFileSync } from 'fs'
import { mkdtemp, rm, symlink, writeFile } from 'fs/promises'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'os'
import { join } from 'path'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { execFileNoThrowWithCwd } from '../../utils/execFileNoThrow.js'
import { gitExe } from '../../utils/git.js'
import {
  attachBridgeProxyConnectTimeout,
  buildBridgeProxyAxiosOptions,
  clearBridgeProxyAgentCacheForTests,
} from '../bridgeApi.js'
import {
  listIntentToAddFiles,
  readWorktreeFile,
} from '../buildWorkspaceDiffResponse.js'
import {
  debugTruncate,
  isInsecureNonLocalhostHttpUrl,
  isLocalhostUrl,
  redactSecrets,
} from '../debugUtils.js'
import { createBridgeSessionsWatch } from '../main/sessionsWatch.js'
import { postInterClaudeMessage } from '../peerSessions.js'
import { rcLog, rcLogClear } from '../rcDebugLog.js'
import type { ReplBridgeHandle } from '../replBridge.js'
import { setReplBridgeHandle } from '../replBridgeHandle.js'
import { createV2ReplTransport } from '../replBridgeTransport.js'
import { buildCCRv2SdkUrl, buildSdkUrl } from '../workSecret.js'

const prevBridgeToken = process.env.CLAUDE_BRIDGE_OAUTH_TOKEN
const prevMacro = (globalThis as Record<string, unknown>).MACRO

beforeAll(() => {
  ;(globalThis as Record<string, unknown>).MACRO ??= { VERSION: '0.0.0-test' }
})

afterAll(() => {
  if (prevMacro === undefined) {
    delete (globalThis as Record<string, unknown>).MACRO
  } else {
    ;(globalThis as Record<string, unknown>).MACRO = prevMacro
  }
})

afterEach(() => {
  clearBridgeProxyAgentCacheForTests()
  setReplBridgeHandle(null)
  if (prevBridgeToken === undefined) {
    delete process.env.CLAUDE_BRIDGE_OAUTH_TOKEN
  } else {
    process.env.CLAUDE_BRIDGE_OAUTH_TOKEN = prevBridgeToken
  }
})

describe('Auditor C & Red-Team 3 fixes — Bridge security, lifecycle & pooling', () => {
  test('R3-H10 & R3-L17: redactSecrets scrubs headers, case variants, escaped nested JSON, standalone Bearer/sk-ant, and full token/secret; rcLog enforces O_NOFOLLOW + 0o600 + redaction', async () => {
    const cases: Array<{ input: string; secret: string }> = [
      {
        input: JSON.stringify({
          type: 'update_environment_variables',
          variables: {
            CLAUDE_CODE_SESSION_ACCESS_TOKEN:
              'sk-ant-secret-token-value-123456',
          },
        }),
        secret: 'sk-ant-secret',
      },
      {
        input: '{"Authorization":"Bearer sk-ant-secret-99999999999"}',
        secret: '99999999999',
      },
      {
        input: '{"x-api-key":"sk-ant-api03-1234567890abcdef"}',
        secret: '1234567890abcdef',
      },
      {
        input: '{"x-trusted-device-token":"devtok-secret-value-xyz"}',
        secret: 'devtok-secret-value-xyz',
      },
      {
        input: '{"work_secret":"ws-secret-value-98765"}',
        secret: 'ws-secret-value-98765',
      },
      {
        input: '{"ACCESS_TOKEN":"sk-ant-case-1234567890abcdef"}',
        secret: 'sk-ant-case',
      },
      {
        input: '{"body":"{\\"access_token\\":\\"sk-ant-nested-1234567890\\"}"}',
        secret: 'sk-ant-nested',
      },
      {
        input: 'Authorization: Bearer my-raw-bearer-token-99999',
        secret: 'my-raw-bearer-token-99999',
      },
      {
        input: 'x-api-key: raw-header-key-abcdef1234',
        secret: 'raw-header-key-abcdef1234',
      },
      {
        input: '{"token":"sk-ant-1234567890ab"}',
        secret: '123456',
      },
      {
        input: '{"secret":"my-super-secret-value-12345"}',
        secret: 'my-super',
      },
    ]

    for (const { input, secret } of cases) {
      const redacted = redactSecrets(input)
      expect(redacted).not.toContain(secret)
      expect(redacted).toContain('[REDACTED]')
      expect(debugTruncate(input)).not.toContain(secret)
    }

    // Verify token/secret do not leak prefix or suffix characters
    expect(redactSecrets('{"token":"abcdefghijklmnopqrst"}')).toBe(
      '{"token":"[REDACTED]"}',
    )
    expect(redactSecrets('{"secret":"abcdefghijklmnopqrst"}')).toBe(
      '{"secret":"[REDACTED]"}',
    )

    // Behavioral rcLog / rcLogClear: refuses symlinks via O_NOFOLLOW, sets 0o600, redacts secrets
    if (process.platform !== 'win32') {
      const dir = await mkdtemp(join(tmpdir(), 'rc-debug-log-test-'))
      try {
        const victim = join(dir, 'victim.txt')
        await writeFile(victim, 'untouched')
        const symLog = join(dir, 'rc-sym.log')
        await symlink(victim, symLog)
        rcLog('Authorization: Bearer should-not-write', symLog)
        rcLogClear(symLog)
        expect(readFileSync(victim, 'utf8')).toBe('untouched')

        const realLog = join(dir, 'rc-real.log')
        rcLog('Authorization: Bearer sk-ant-leaked-secret-value', realLog)
        const content = readFileSync(realLog, 'utf8')
        expect(content).not.toContain('sk-ant-leaked-secret-value')
        expect(content).toContain('[REDACTED]')
        expect(lstatSync(realLog).mode & 0o777).toBe(0o600)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  test('C-H4, C-H5 & R3-L19: isLocalhostUrl restricts scheme, rejects embedded credentials & non-canonical IPs; workSecret validates sessionId', () => {
    expect(isLocalhostUrl('http://localhost:8211')).toBe(true)
    expect(isLocalhostUrl('https://localhost:8211')).toBe(true)
    expect(isLocalhostUrl('http://127.0.0.1:8211')).toBe(true)
    expect(isLocalhostUrl('http://[::1]:8211')).toBe(true)
    expect(isLocalhostUrl('http://localhost.example.com')).toBe(false)
    expect(isLocalhostUrl('http://example.com/localhost')).toBe(false)
    expect(isLocalhostUrl('http://example.com/?x=127.0.0.1')).toBe(false)
    // R3-L19: embedded credentials, non-http(s) schemes, non-canonical IPv4
    expect(isLocalhostUrl('http://user:pass@localhost:8080')).toBe(false)
    expect(isLocalhostUrl('http://user@127.0.0.1:8080')).toBe(false)
    expect(isLocalhostUrl('ws://localhost:8080')).toBe(false)
    expect(isLocalhostUrl('file://localhost/etc/passwd')).toBe(false)
    expect(isLocalhostUrl('http://0x7f000001:8080')).toBe(false)
    expect(isLocalhostUrl('http://2130706433:8080')).toBe(false)
    expect(isLocalhostUrl('http://0177.0.0.1:8080')).toBe(false)

    expect(isInsecureNonLocalhostHttpUrl('http://localhost:8211')).toBe(false)
    expect(isInsecureNonLocalhostHttpUrl('http://127.0.0.1:8211')).toBe(false)
    expect(isInsecureNonLocalhostHttpUrl('http://[::1]:8211')).toBe(false)
    expect(isInsecureNonLocalhostHttpUrl('https://api.anthropic.com')).toBe(
      false,
    )
    expect(isInsecureNonLocalhostHttpUrl('http://localhost.example.com')).toBe(
      true,
    )
    expect(isInsecureNonLocalhostHttpUrl('http://example.com/localhost')).toBe(
      true,
    )
    expect(
      isInsecureNonLocalhostHttpUrl('http://user:pass@localhost:8080'),
    ).toBe(true)

    expect(buildSdkUrl('http://localhost.example.com', 'sess_1')).toBe(
      'ws://localhost.example.com/v1/session_ingress/ws/sess_1',
    )
    expect(buildSdkUrl('http://localhost:8211', 'sess_1')).toBe(
      'ws://localhost:8211/v2/session_ingress/ws/sess_1',
    )
    expect(() =>
      buildSdkUrl('https://api.anthropic.com', '../../admin'),
    ).toThrow(/Invalid sessionId/)
    expect(() =>
      buildCCRv2SdkUrl('https://api.anthropic.com', '../escape'),
    ).toThrow(/Invalid sessionId/)
  })

  test('C-H6 & R3-M14: listIntentToAddFiles skips rename source token; readWorktreeFile refuses symlinks and enforces bounded MAX_FILE_BYTES read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ws-diff-audit-'))
    try {
      const git = async (args: string[]) =>
        execFileNoThrowWithCwd(gitExe(), args, { cwd: dir })
      expect((await git(['init'])).code).toBe(0)
      await writeFile(join(dir, ' A fake.txt'), 'original\n')
      expect((await git(['add', ' A fake.txt'])).code).toBe(0)
      expect(
        (
          await git([
            '-c',
            'user.email=t@t',
            '-c',
            'user.name=t',
            'commit',
            '-m',
            'init',
          ])
        ).code,
      ).toBe(0)
      expect((await git(['mv', ' A fake.txt', 'renamed.txt'])).code).toBe(0)
      await writeFile(join(dir, 'real-ita.txt'), 'new\n')
      expect((await git(['add', '-N', 'real-ita.txt'])).code).toBe(0)

      const ita = await listIntentToAddFiles(dir)
      expect(ita).toEqual(['real-ita.txt'])

      const outside = await mkdtemp(join(tmpdir(), 'ws-diff-outside-'))
      try {
        const secretPath = join(outside, 'secret.txt')
        await writeFile(secretPath, 'top-secret\n')
        const linkPath = join(dir, 'link-to-secret.txt')
        await symlink(secretPath, linkPath)
        const permCtx = {
          mode: 'default',
          additionalWorkingDirectories: new Map([
            [dir, { path: dir, source: 'session' }],
          ]),
          alwaysAllowRules: {},
          alwaysDenyRules: {},
          alwaysAskRules: {},
          isBypassPermissionsModeAvailable: false,
        } as unknown as Parameters<typeof readWorktreeFile>[1]
        const symRes = await readWorktreeFile(linkPath, permCtx)
        expect(symRes.kind).toBe('restricted')

        const plainRes = await readWorktreeFile(
          join(dir, 'real-ita.txt'),
          permCtx,
        )
        expect(plainRes).toEqual({ kind: 'ok', content: 'new\n' })

        // R3-M14: multi-chunk bounded handle.read() preserves content intact and rejects > maxBytes
        const multiChunkContent = 'x'.repeat(150 * 1024)
        const multiChunkPath = join(dir, 'multichunk.txt')
        await writeFile(multiChunkPath, multiChunkContent)
        const okMulti = await readWorktreeFile(multiChunkPath, permCtx)
        expect(okMulti).toEqual({ kind: 'ok', content: multiChunkContent })
        const tooLargeCustom = await readWorktreeFile(
          multiChunkPath,
          permCtx,
          100 * 1024,
        )
        expect(tooLargeCustom).toEqual({ kind: 'too-large' })
        const hugePath = join(dir, 'oversized.txt')
        await writeFile(hugePath, Buffer.alloc(10_000_001, 0x61))
        const largeRes = await readWorktreeFile(hugePath, permCtx)
        expect(largeRes).toEqual({ kind: 'too-large' })
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('C-M20 & R3-L18: bridgeProxyAgentCache uses LRU eviction and attachBridgeProxyConnectTimeout isolates connectOpts.signal', async () => {
    // R3-L18: cache entry 0 touched before eviction must survive 16 new entries while entry 1 is evicted
    const primary = buildBridgeProxyAxiosOptions('https://api.anthropic.com', {
      HTTPS_PROXY: 'http://127.0.0.1:18000',
    }).httpsAgent
    const second = buildBridgeProxyAxiosOptions('https://api.anthropic.com', {
      HTTPS_PROXY: 'http://127.0.0.1:18001',
    }).httpsAgent
    expect(primary).toBeDefined()
    expect(second).toBeDefined()

    // Touch primary to refresh LRU recency (now `second` is least recently used)
    const primaryHit = buildBridgeProxyAxiosOptions(
      'https://api.anthropic.com',
      { HTTPS_PROXY: 'http://127.0.0.1:18000' },
    ).httpsAgent
    expect(primaryHit).toBe(primary)

    // Fill cache beyond capacity (16 total -> insert 15 more distinct proxies)
    for (let i = 2; i < 17; i++) {
      buildBridgeProxyAxiosOptions('https://api.anthropic.com', {
        HTTPS_PROXY: `http://127.0.0.1:${18000 + i}`,
      })
    }

    // Primary survived LRU eviction; second was evicted and recreated as a new instance
    const primaryAfter = buildBridgeProxyAxiosOptions(
      'https://api.anthropic.com',
      { HTTPS_PROXY: 'http://127.0.0.1:18000' },
    ).httpsAgent
    expect(primaryAfter).toBe(primary)

    const secondAfter = buildBridgeProxyAxiosOptions(
      'https://api.anthropic.com',
      { HTTPS_PROXY: 'http://127.0.0.1:18001' },
    ).httpsAgent
    expect(secondAfter).not.toBe(second)

    const agent = new HttpsProxyAgent('http://127.0.0.1:8888')
    const baseOpts = (
      agent as unknown as { connectOpts: Record<string, unknown> }
    ).connectOpts
    expect(baseOpts.signal).toBeUndefined()

    const seenSignals: AbortSignal[] = []
    ;(
      agent as unknown as {
        connect: (
          this: { connectOpts?: { signal?: AbortSignal } },
          req: unknown,
          opts: unknown,
        ) => Promise<unknown>
      }
    ).connect = async function () {
      if (this.connectOpts?.signal) {
        seenSignals.push(this.connectOpts.signal)
      }
      throw new Error('synthetic')
    }
    attachBridgeProxyConnectTimeout(agent, 50)
    await expect(
      agent.connect({} as never, { host: 'example.com', port: 443 } as never),
    ).rejects.toThrow('synthetic')
    expect(baseOpts.signal).toBeUndefined()
    expect(seenSignals).toHaveLength(1)
  })

  test('R3-H6: sessionsWatch resets consecutiveAuth401Retries on park/stop/start and always destroys non-200 response body', async () => {
    let currentToken = 'tok-0'
    let refreshCalls = 0
    const destroyedBodies: string[] = []
    const states: Array<{ state: string; reason?: string }> = []
    let failAllAuth = true

    const makeBody = (tag: string) => {
      const stream = new PassThrough()
      const origDestroy = stream.destroy.bind(stream)
      stream.destroy = ((...args: Parameters<typeof origDestroy>) => {
        destroyedBodies.push(tag)
        return origDestroy(...args)
      }) as typeof stream.destroy
      return stream
    }

    const watch = createBridgeSessionsWatch({
      getAccessToken: () => currentToken,
      onAuth401: async () => {
        refreshCalls++
        currentToken = `tok-${refreshCalls}`
        return true
      },
      onFrame: () => {},
      onStateChange: (state, reason) => states.push({ state, reason }),
      api: {
        async mintResumeToken() {
          if (failAllAuth) {
            // Return 401 first, then 200 after refresh so open() takes the 2nd 401
            if (currentToken === 'tok-0' || currentToken === 'tok-2') {
              return { status: 401 }
            }
          }
          return { status: 200, resumeToken: 'rt_12345' }
        },
        async open() {
          if (failAllAuth) {
            return { status: 401, body: makeBody(`open-${currentToken}`) }
          }
          return { status: 403, body: makeBody('open-403') }
        },
      },
    })

    // Attempt 1: mint 401 (refresh #1) -> mint 200 -> open 401 (refresh #2) -> open 401 (cap hit) -> parked(auth)
    watch.start()
    await new Promise(r => setTimeout(r, 60))
    expect(refreshCalls).toBe(2)
    expect(states.some(s => s.state === 'parked' && s.reason === 'auth')).toBe(
      true,
    )
    // Both non-200 open bodies (1st 401 AND 2nd 401) must have been destroyed
    expect(destroyedBodies.length).toBeGreaterThanOrEqual(2)

    // After stop() + start(), consecutiveAuth401Retries MUST be reset so refresh runs again
    watch.stop()
    watch.start()
    await new Promise(r => setTimeout(r, 60))
    expect(refreshCalls).toBeGreaterThan(2)

    // Non-401 non-200 response (403) also destroys opened.body
    failAllAuth = false
    watch.stop()
    watch.start()
    await new Promise(r => setTimeout(r, 60))
    watch.stop()
    expect(destroyedBodies).toContain('open-403')
  })

  test('R3-H7: createV2ReplTransport fires onClose ONCE (4090 epoch_conflict, not overwritten by 4091) and marks disconnected', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.pathname.endsWith('/worker')) {
          return new Response(JSON.stringify({ external_metadata: {} }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (req.method === 'PUT' && url.pathname.endsWith('/worker')) {
          return new Response(
            JSON.stringify({ error: { message: 'epoch mismatch' } }),
            {
              status: 409,
              headers: { 'Content-Type': 'application/json' },
            },
          )
        }
        // Hold SSE stream open quietly
        return new Response(
          new ReadableStream({
            start() {},
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          },
        )
      },
    })

    try {
      const transport = await createV2ReplTransport({
        sessionUrl: `http://127.0.0.1:${server.port}/v1/sessions/sess_r3h7`,
        ingressToken: 'tok-r3h7',
        sessionId: 'sess_r3h7',
        epoch: 1,
        outboundOnly: true,
        getAuthToken: () => 'tok-r3h7',
      })

      const closeEvents: Array<{ code?: number; cause?: string }> = []
      transport.setOnClose((code, cause) => {
        closeEvents.push({ code, cause })
      })

      transport.connect()
      await new Promise(r => setTimeout(r, 150))

      // Must fire onClose EXACTLY ONCE with 4090 / epoch_conflict (no trailing 4091!)
      expect(closeEvents).toEqual([{ code: 4090, cause: 'epoch_conflict' }])
      expect(transport.isConnectedStatus()).toBe(false)
      expect(transport.getStateLabel()).toBe('closed')
      // Post-close write must resolve safely without sending
      await expect(
        transport.write({ type: 'result' } as never),
      ).resolves.toBeUndefined()
    } finally {
      server.stop(true)
    }
  })

  test('R3-M15: postInterClaudeMessage enforces maxRedirects: 0 on authenticated axios.post', async () => {
    process.env.CLAUDE_BRIDGE_OAUTH_TOKEN = 'test-bridge-oauth-token'
    setReplBridgeHandle({
      bridgeSessionId: 'session_011111111111111111111111',
      sessionIngressUrl: 'https://bridge.example.test',
    } as unknown as ReplBridgeHandle)

    let capturedConfig: Record<string, unknown> | undefined
    const postSpy = spyOn(axios, 'post').mockImplementation((async (
      _url: string,
      _data: unknown,
      config?: Record<string, unknown>,
    ) => {
      capturedConfig = config
      return { status: 200, data: {} }
    }) as unknown as typeof axios.post)

    try {
      const res = await postInterClaudeMessage(
        'session_022222222222222222222222',
        'hello peer',
        { fromName: 'tester' },
      )
      expect(res).toEqual({ ok: true })
      expect(capturedConfig?.maxRedirects).toBe(0)
    } finally {
      postSpy.mockRestore()
    }
  })
})
